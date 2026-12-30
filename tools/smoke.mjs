/**
 * Offline smoke test for dsh-task-toast-summary.
 *
 *   node tools/smoke.mjs
 *
 * No Windows registry, no PowerShell, no real toast: all side effects go
 * through injected seams or a scratch DSH_HOME.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import vm from 'node:vm';

import {
	ATTENTION_TOAST_GROUP,
	apply,
	approvalBody,
	completionBody,
	createNotifier,
	DEFAULT_CONFIG,
	isSubagentSession,
	name,
	normalizeConfig,
	preview,
	questionBody,
	textOfMessage,
	toastTagForAttention,
	toastMarkup,
	xmlText
} from '../lib/index.js';
import {
	ATTENTION_CLICK_ACK_HEADER,
	ATTENTION_CLICK_ACK_PATH,
	ATTENTION_CLICK_DIR,
	ATTENTION_CLICK_HEADER,
	ATTENTION_CLICK_PATH,
	createAttentionTracker,
	attentionTokenDigest,
	isAttentionToken
} from '../lib/attention.js';
import { createForegroundMonitor } from '../lib/display-state.js';
import {
	createAttentionClickAckHandler,
	createAttentionClickHandler,
	createNavigationHandoff
} from '../lib/navigation-handoff.js';

const scratch = mkdtempSync(join(tmpdir(), 'dsh-task-toast-summary-smoke-'));
process.env.DSH_HOME = scratch;

let passed = 0;
const sleep = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}
function invokePoll(handler, req) {
	const out = { status: 0, body: '' };
	handler(req, {
		writeHead(status) { out.status = status; },
		end(body) { out.body = body || ''; }
	});
	out.json = out.body ? JSON.parse(out.body) : null;
	return out;
}
function invokeAckRaw(handler, rawBody, extraHeaders = {}) {
	return new Promise((resolve, reject) => {
		const req = Readable.from([Buffer.from(rawBody, 'utf8')]);
		req.method = 'POST';
		req.headers = {
			[ATTENTION_CLICK_HEADER]: 'attention-click',
			'content-type': 'application/json',
			...extraHeaders
		};
		const out = { status: 0, body: '', json: null };
		handler(req, {
			writeHead(status) { out.status = status; },
			end(payload) {
				out.body = payload || '';
				try { out.json = out.body ? JSON.parse(out.body) : null; } catch (error) { reject(error); return; }
				resolve(out);
			}
		});
	});
}
function invokeAck(handler, body, extraHeaders = {}) {
	return invokeAckRaw(handler, JSON.stringify(body), extraHeaders);
}
async function createToastClientHarness({ fetchImpl, openSession = async () => {}, visibility = 'visible' }) {
	const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
	const saved = {
		window: globalThis.window,
		document: globalThis.document,
		fetch: globalThis.fetch,
		setInterval: globalThis.setInterval,
		clearInterval: globalThis.clearInterval,
		dateNow: Date.now,
		consoleWarn: console.warn
	};
	let definition;
	let cleanup;
	let intervalClears = 0;
	const listeners = new Map();
	const intervals = [];
	const requests = [];
	const warnings = [];
	const clock = { value: 1000000 };
	const document = {
		visibilityState: visibility,
		addEventListener(name, fn) { listeners.set('document:' + name, fn); },
		removeEventListener(name) { listeners.delete('document:' + name); }
	};
	const window = {
		addEventListener(name, fn) { listeners.set('window:' + name, fn); },
		removeEventListener(name) { listeners.delete('window:' + name); },
		__ModuleLoader__: { load(value) { definition = value; } }
	};
	const flush = async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
		await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	globalThis.window = window;
	globalThis.document = document;
	globalThis.fetch = async (url, options) => {
		requests.push({ url, options });
		return fetchImpl(url, options);
	};
	globalThis.setInterval = (fn) => {
		intervals.push(fn);
		return intervals.length;
	};
	globalThis.clearInterval = () => { intervalClears += 1; };
	Date.now = () => clock.value;
	console.warn = (...args) => { warnings.push(args.join(' ')); };
	vm.runInThisContext(source, { filename: 'client.js' });
	const plugin = definition.factory();
	assert.deepEqual(plugin.inject, ['uiWorkspace']);
	plugin.apply({
		uiWorkspace: { openSession },
		effect(fn) { cleanup = fn(); }
	});
	await flush();
	return {
		requests,
		warnings,
		listeners,
		intervals,
		clock,
		document,
		async poll() {
			const fn = intervals[intervals.length - 1];
			if (fn) fn();
			await flush();
		},
		async event(name) {
			const fn = listeners.get(name);
			if (fn) fn();
			await flush();
		},
		finish() {
			if (cleanup) cleanup();
			return { intervalClears };
		},
		restore() { restoreToastClientGlobals(saved); },
	};
}
function restoreToastClientGlobals(saved) {
	for (const key of Object.keys(saved)) {
		if (key === 'dateNow') {
			Date.now = saved.dateNow;
		} else if (key === 'consoleWarn') {
			console.warn = saved.consoleWarn;
		} else if (saved[key] === undefined) {
			delete globalThis[key];
		} else {
			globalThis[key] = saved[key];
		}
	}
}
function captureToastClientGlobals() {
	return {
		window: globalThis.window,
		document: globalThis.document,
		fetch: globalThis.fetch,
		setInterval: globalThis.setInterval,
		clearInterval: globalThis.clearInterval,
		dateNow: Date.now,
		consoleWarn: console.warn
	};
}
const human = { id: 's1', session: { id: 's1', header: {} } };

async function test(label, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`ok   ${label}`);
	} catch (error) {
		console.error(`FAIL ${label}`);
		throw error;
	}
}

function makeCtx() {
	const listeners = new Map();
	const options = new Map();
	const cleanups = [];
	return {
		listeners,
		options,
		on(event, listener, opts) {
			const list = listeners.get(event) ?? [];
			if (opts === true || (opts !== null && typeof opts === 'object' && opts.prepend)) list.unshift(listener);
			else list.push(listener);
			listeners.set(event, list);
			options.set(event, opts);
			let active = true;
			const dispose = () => {
				if (!active) return false;
				active = false;
				const current = listeners.get(event) ?? [];
				const at = current.indexOf(listener);
				if (at >= 0) current.splice(at, 1);
				return true;
			};
			cleanups.push(dispose);
			return dispose;
		},
		effect(factory) {
			const cleanup = factory();
			if (typeof cleanup === 'function') cleanups.push(cleanup);
			return cleanup;
		},
		dispose() {
			for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		},
		emit(event, ...args) {
			let result;
			for (const listener of listeners.get(event) ?? []) result = listener(...args);
			return result;
		},
		waterfall(event, ...args) {
			const inner = args.pop();
			const hooks = [...(listeners.get(event) ?? [])];
			let index = 0;
			const next = () => {
				const hook = hooks[index];
				index += 1;
				return hook ? hook(...args, next) : inner(...args);
			};
			return next();
		}
	};
}

function mount(config, sessionHeader = { id: 's1', cwd: 'C:\\work\\demo' }) {
	const ctx = makeCtx();
	const shown = [];
	const dismissed = [];
	const calls = { click: [], brand: [] };
	let disposeCalls = 0;
	const notifier = {
		notify: (input) => shown.push(input),
		notifyWhenReady: (input) => { shown.push(input); return Promise.resolve(true); },
		dismissAttention: (tag) => { dismissed.push(tag); return true; },
		dispose: () => { disposeCalls += 1; }
	};
	const runtime = apply(ctx, { attentionGraceMs: 0, ...config }, {
		notifier,
		// Keep token counts local to this test; persistence has dedicated coverage.
		attentionTracker: createAttentionTracker({ graceMs: typeof config.attentionGraceMs === 'number' ? config.attentionGraceMs : 0 }),
		registerBrand: (...args) => { calls.brand.push(args); return { written: true }; },
		registerClick: (...args) => { calls.click.push(args); return { registered: true }; }
	});
	const session = { id: 's1', header: sessionHeader };
	const emit = (type, data, time = 1000) => ctx.emit('session/event', session, { type, data, time });
	return { ctx, shown, dismissed, calls, runtime, session, emit, notifier, disposeCalls: () => disposeCalls };
}

function assistantEvent(content, time = 1000) {
	return {
		turn: 1,
		step: 1,
		message: {
			role: 'assistant',
			content: typeof content === 'string' ? [{ type: 'text', text: content }] : content
		}
	};
}

await test('package identity and defaults', () => {
	assert.equal(name, 'dsh-task-toast-summary');
	const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	assert.equal(manifest.version, '1.2.1');
	assert.equal(manifest.engines.dsh, '^0.3.0-rc.4 || ^0.4.0-rc.1', 'the DSH compatibility range must keep the 0.4 plugin surface enabled');
	assert.equal(DEFAULT_CONFIG.title, 'DSH 任务提醒');
	assert.equal(DEFAULT_CONFIG.summaryChars, 80);
	assert.equal(DEFAULT_CONFIG.attentionGraceMs, 1500);
	assert.equal(DEFAULT_CONFIG.completionDuration, 'short');
	assert.equal(DEFAULT_CONFIG.attentionDuration, 'long');
	assert.equal(DEFAULT_CONFIG.completionSound, 'default');
	assert.equal(DEFAULT_CONFIG.attentionSound, 'reminder');
	assert.equal(DEFAULT_CONFIG.dismissResolvedAttention, true);
	assert.equal(DEFAULT_CONFIG.fullscreenOverlay, false);
	assert.equal(DEFAULT_CONFIG.fullscreenOverlayMs, 6000);
	assert.equal(DEFAULT_CONFIG.fullscreenOverlayCorner, 'top-right');
	assert.equal(normalizeConfig({ dismissResolvedAttention: false }).dismissResolvedAttention, false);
	assert.equal(normalizeConfig({ dismissResolvedAttention: 'no' }).dismissResolvedAttention, true);
	assert.equal(toastTagForAttention('a'.repeat(36)), 'dsh' + 'a'.repeat(12));
	assert.equal(toastTagForAttention('not-a-token'), undefined);
	const cfg = normalizeConfig({ summaryChars: 9999, maxConcurrent: 99, enabled: 'false', title: '  ' });
	assert.equal(cfg.summaryChars, 180);
	assert.equal(cfg.maxConcurrent, 16);
	assert.equal(cfg.enabled, true, 'non-boolean config falls back to the default');
	assert.equal(cfg.title, DEFAULT_CONFIG.title);
	assert.equal(normalizeConfig({ attentionGraceMs: 99999 }).attentionGraceMs, 10000);
	assert.equal(normalizeConfig({ attentionGraceMs: 'soon' }).attentionGraceMs, 1500);
	const game = normalizeConfig({ fullscreenOverlay: true, fullscreenOverlayMs: 99999, fullscreenOverlayCorner: 'BOTTOM-LEFT' });
	assert.equal(game.fullscreenOverlay, true);
	assert.equal(game.fullscreenOverlayMs, 15000);
	assert.equal(game.fullscreenOverlayCorner, 'bottom-left');
	assert.equal(normalizeConfig({ fullscreenOverlayMs: 1 }).fullscreenOverlayMs, 2000);
	assert.equal(normalizeConfig({ fullscreenOverlayCorner: 'middle' }).fullscreenOverlayCorner, 'top-right');
	const styled = normalizeConfig({
		completionDuration: ' LONG ',
		attentionDuration: 'forever',
		completionSound: ' SILENT ',
		attentionSound: 'Mail'
	});
	assert.equal(styled.completionDuration, 'long');
	assert.equal(styled.attentionDuration, DEFAULT_CONFIG.attentionDuration);
	assert.equal(styled.completionSound, 'silent');
	assert.equal(styled.attentionSound, 'mail');
	const invalidStyle = normalizeConfig({ completionSound: 'beep', attentionSound: 42, completionDuration: true });
	assert.equal(invalidStyle.completionSound, DEFAULT_CONFIG.completionSound);
	assert.equal(invalidStyle.attentionSound, DEFAULT_CONFIG.attentionSound);
	assert.equal(invalidStyle.completionDuration, DEFAULT_CONFIG.completionDuration);
});

await test('textOfMessage ignores tool calls and reasoning', () => {
	const text = textOfMessage({ content: [
		{ type: 'thinking', thinking: 'secret' },
		{ type: 'tool_use', name: 'bash' },
		{ type: 'text', text: '第一部分' },
		{ type: 'text', text: '第二部分' }
	] });
	assert.equal(text, '第一部分\n第二部分');
	assert.equal(textOfMessage({ content: [{ type: 'text' }] }), '');
});

await test('preview collapses whitespace and truncates', () => {
	assert.equal(preview('  a\n b\tc  ', 20), 'a b c');
	assert.equal(preview('abcdefghijklmnopqrst', 5), 'abcd…');
	assert.equal(preview('😀😀😀', 3), '😀😀😀', 'emoji count as characters, not UTF-16 code units');
	assert.equal(preview('😀😀😀😀', 3), '😀😀…');
});

await test('completion body says what was completed', () => {
	assert.equal(completionBody('已完成后端接入，并补齐了三个渠道的签名。'), '已完成：已完成后端接入，并补齐了三个渠道的签名。');
	assert.equal(completionBody('   '), '已完成：本轮没有文字回复');
	assert.equal(completionBody('x'.repeat(500), 20).length, '已完成：'.length + 20);
});

await test('question / approval bodies use only known fields', () => {
	assert.equal(questionBody({ questions: [{ question: '选 A 还是 B？' }] }), '需要你确认：选 A 还是 B？');
	assert.equal(questionBody({}), '需要你确认：请回到 DSH 查看');
	assert.equal(approvalBody({ toolName: 'bash' }), '需要授权：bash');
	assert.equal(approvalBody({ unmapped: 'x' }), '需要授权：请回到 DSH 查看');
	assert.equal(
		approvalBody({ toolName: 'bash', reason: 'run tests', displayReason: { zh: '需要运行测试', en: 'Run tests' } }),
		'需要授权：bash · 需要运行测试'
	);
	assert.equal(approvalBody({ toolName: 'bash', displayReason: { en: 'Run tests' } }), '需要授权：bash · Run tests');
});

await test('XML escaping and protocol markup', () => {
	assert.equal(xmlText('a&b<c>"d"\'e'), 'a&amp;b&lt;c&gt;&quot;d&quot;&apos;e');
	const markup = toastMarkup('T&T', '已完成：<b>');
	assert.match(markup, /<text id="1">T&amp;T<\/text>/);
	assert.match(markup, /<text id="2">已完成：&lt;b&gt;<\/text>/);
	assert.match(markup, /activationType="protocol" launch="dsh-task-toast-summary:\/\/focus"/);
	assert.doesNotMatch(toastMarkup('T', 'B', false), /activationType/);
	assert.match(toastMarkup('T', 'B', true, 'dsh-task-toast-summary://attention?id=abc'), /launch="dsh-task-toast-summary:\/\/attention\?id=abc"/);
	const longReminder = toastMarkup('T', 'B', true, 'dsh-task-toast-summary://attention?id=abc', { duration: 'long', sound: 'reminder' });
	assert.match(longReminder, /^<toast duration="long" activationType="protocol" launch="dsh-task-toast-summary:\/\/attention\?id=abc">/);
	assert.match(longReminder, /<audio src="ms-winsoundevent:Notification\.Reminder" loop="false"\/><\/toast>$/);
	const silentShort = toastMarkup('T', 'B', false, '', { duration: 'short', sound: 'silent' });
	assert.match(silentShort, /^<toast duration="short"><visual>/);
	assert.match(silentShort, /<audio silent="true"\/><\/toast>$/);
	assert.doesNotMatch(toastMarkup('T', 'B', false, '', { duration: 'forever', sound: 'beep' }), /duration=|audio/);
});

await test('mount uses seams and global listeners', async () => {
	const { calls, ctx, notifier, disposeCalls } = mount({ enabled: true });
	assert.equal(calls.click.length, 1);
	assert.equal(calls.click[0][2], 'dsh-task-toast-summary');
	assert.equal(calls.click[0][4], process.execPath, 'click registration records the running DSH executable');
	assert.equal(calls.brand.length, 1);
	assert.equal(calls.brand[0][0], 'Dsh.TaskToastSummary.Notify');
	assert.equal(calls.brand[0][2], 'DSH 任务提醒');
	for (const event of ['session/event', 'session/disposed']) {
		assert.deepEqual(ctx.options.get(event), { global: true }, `${event} must be global`);
	}
	for (const event of ['user-questions/request', 'approval/request']) {
		assert.deepEqual(ctx.options.get(event), { global: true, prepend: true }, `${event} must observe before the Remote UI forwarder can claim it`);
	}
	ctx.dispose();
	assert.equal(disposeCalls(), 1, 'unloading the plugin disposes its notifier');
	for (const event of ['session/event', 'user-questions/request', 'approval/request', 'session/disposed']) {
		assert.equal((ctx.listeners.get(event) ?? []).length, 0, `${event} listener must be owned by the plugin`);
	}
});

await test('completed turn produces a summary toast', async () => {
	const { shown, emit, runtime } = mount({ enabled: true });
	emit('turn/start', { turn: 1 }, 1000);
	emit('assistant/message', assistantEvent('正在处理...\n已完成后端接入，并补齐了三个渠道的签名。'), 2000);
	emit('assistant/message', assistantEvent('最终答复：接入完成。'), 3000);
	emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4000);
	assert.equal(shown.length, 1);
	assert.equal(shown[0].title, 'DSH 任务提醒');
	assert.equal(shown[0].body, '已完成：最终答复：接入完成。');
	assert.equal(shown[0].duration, 'short');
	assert.equal(shown[0].sound, 'default');
	const completedToken = shown[0].launch.split('=')[1];
	assert.equal(isAttentionToken(completedToken), true, 'completion toasts carry a one-shot session navigation token');
	assert.deepEqual(runtime.attention.consume(completedToken), { sessionId: 's1', kind: 'completion' });
});

await test('completion and attention styles follow their own config and stay independent', async () => {
	const { ctx, shown, emit } = mount({
		enabled: true,
		completionDuration: 'long',
		completionSound: 'silent',
		attentionDuration: 'short',
		attentionSound: 'im'
	});
	emit('turn/start', { turn: 1 }, 1000);
	emit('assistant/message', assistantEvent('自定义样式'), 2000);
	emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3000);
	assert.deepEqual(shown.map(({ duration, sound }) => ({ duration, sound })), [{ duration: 'long', sound: 'silent' }]);
	const pending = deferred();
	ctx.emit('user-questions/request', { agent: human, questions: ['自定义提醒？'] }, () => pending.promise);
	await sleep(15);
	assert.deepEqual(shown.map(({ duration, sound }) => ({ duration, sound })), [
		{ duration: 'long', sound: 'silent' },
		{ duration: 'short', sound: 'im' }
	]);
	pending.resolve('pass');
});

await test('request observers run ahead of a claiming UI forwarder and see its pending outcome', async () => {
	const ctx = makeCtx();
	let answer;
	const uiOutcome = new Promise((resolve) => { answer = resolve; });
	// This models the Host's Remote UI forwarder: it claims the waterfall and
	// waits for the client without calling the next listener until the UI delegates.
	ctx.on('approval/request', () => uiOutcome);
	const shown = [];
	const runtime = apply(ctx, { enabled: true, attentionGraceMs: 0 }, {
		notifier: { notifyWhenReady(input) { shown.push(input); return Promise.resolve(true); }, dispose() {} },
		attentionTracker: createAttentionTracker({ graceMs: 0 }),
		registerBrand: () => Promise.resolve(true),
		registerClick: () => Promise.resolve(true)
	});
	const outcome = ctx.waterfall('approval/request', { agent: human, toolName: 'bash' }, () => Promise.resolve('unavailable'));
	assert.equal(outcome, uiOutcome);
	await sleep(15);
	assert.deepEqual(shown.map((item) => item.body), ['需要授权：bash']);
	answer('allowed-once');
	assert.equal(await outcome, 'allowed-once');
	await sleep(1);
	assert.equal(runtime.attention.tokenCount, 1);
	assert.deepEqual(runtime.attention.consume(shown[0].launch.split('=')[1]), { sessionId: 's1', kind: 'approval' });
	ctx.dispose();
});

await test('a final assistant message with no text clears the interim summary', () => {
	const { shown, emit } = mount({ enabled: true });
	emit('turn/start', { turn: 1 }, 1000);
	emit('assistant/message', assistantEvent('我先检查一下环境。'), 2000);
	emit('assistant/message', assistantEvent([{ type: 'tool_use', name: 'shell' }]), 3000);
	emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4000);
	assert.deepEqual(shown.map((item) => item.body), ['已完成：本轮没有文字回复']);
});

await test('non-completed turn and subagent sessions stay silent', () => {
	const { shown, emit } = mount({ enabled: true });
	emit('turn/end', { turn: 1, reason: { kind: 'error' } }, 1000);
	assert.equal(shown.length, 0);
	const sub = mount({ enabled: true }, { id: 's2', origin: 'subagent' });
	sub.emit('turn/start', { turn: 1 }, 1000);
	sub.emit('assistant/message', assistantEvent('子任务'), 2000);
	sub.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3000);
	assert.equal(sub.shown.length, 0);
	assert.equal(isSubagentSession({ header: { origin: 'subagent', parentSession: 's1' } }), true);
	assert.equal(isSubagentSession({ header: { parentSession: 's1' } }), false, 'parentSession alone is not a subagent');
	assert.equal(isSubagentSession({ header: { origin: 'side', parentSession: 's1' } }), false);
	assert.equal(isSubagentSession({ header: { origin: 'rewind', parentSession: 's1' } }), false);
	assert.equal(isSubagentSession({ header: {} }), false);
});

await test('side conversations and rewinds still remind the user', () => {
	for (const origin of ['side', 'rewind']) {
		const run = mount({ enabled: true }, { id: 's1', origin, parentSession: 'root' });
		run.emit('turn/start', { turn: 1 });
		run.emit('assistant/message', assistantEvent('分叉任务完成'));
		run.emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
		assert.deepEqual(run.shown.map((item) => item.body), ['已完成：分叉任务完成'], origin);
	}
});

await test('pending question and approval notify once and preserve the exact waterfall result', async () => {
	const { ctx, shown, runtime } = mount({ enabled: true });
	const question = deferred();
	const approval = deferred();
	let nextCalls = 0;
	const qOutcome = ctx.emit('user-questions/request', { agent: human, questions: [{ question: '要不要继续？' }] }, () => { nextCalls += 1; return question.promise; });
	const aOutcome = ctx.emit('approval/request', { agent: human, toolName: 'bash', displayReason: { zh: '需要运行测试' } }, () => { nextCalls += 1; return approval.promise; });
	assert.equal(qOutcome, question.promise);
	assert.equal(aOutcome, approval.promise);
	assert.equal(nextCalls, 2);
	assert.equal(shown.length, 0, 'nothing is shown before the grace period confirms a human is still needed');
	await sleep(15);
	assert.deepEqual(shown.map((item) => item.body), ['需要你确认：要不要继续？', '需要授权：bash · 需要运行测试']);
	for (const item of shown) {
		assert.match(item.launch, /^dsh-task-toast-summary:\/\/attention\?id=[0-9a-f]{36}$/);
		assert.equal(isAttentionToken(item.launch.split('=')[1]), true);
		assert.equal(item.duration, 'long');
		assert.equal(item.sound, 'reminder');
	}
	assert.notEqual(shown[0].launch, shown[1].launch);
	assert.equal(runtime.attention.pendingCount, 2);
	assert.equal(runtime.attention.tokenCount, 2);
	question.resolve('pass');
	approval.resolve('allowed-once');
	await sleep(1);
	assert.equal(runtime.attention.pendingCount, 0);
	assert.equal(runtime.attention.tokenCount, 2, 'navigation tokens stay usable after the requests are answered');
});

await test('resolved approval and question each dismiss only their own tagged attention toast', async () => {
	const { ctx, shown, dismissed, runtime } = mount({ enabled: true, attentionGraceMs: 0 });
	const question = deferred();
	const approval = deferred();
	ctx.emit('user-questions/request', { agent: human, questions: ['继续？'] }, () => question.promise);
	ctx.emit('approval/request', { agent: human, toolName: 'bash' }, () => approval.promise);
	await sleep(15);
	assert.equal(shown.length, 2);
	assert.equal(dismissed.length, 0, 'pending requests keep their reminders');
	for (const item of shown) {
		assert.equal(item.dismissible, true);
		assert.equal(item.tag, toastTagForAttention(item.launch.split('=')[1]));
		assert.match(item.tag, /^dsh[0-9a-f]{12}$/);
		assert.equal(item.tag.length, 15);
	}
	assert.notEqual(shown[0].tag, shown[1].tag);
	const [questionTag, approvalTag] = shown.map((item) => item.tag);
	question.resolve('pass');
	await sleep(5);
	assert.deepEqual(dismissed, [questionTag], 'answering the question must not dismiss the approval reminder');
	assert.deepEqual(runtime.attention.consume(shown[0].launch.split('=')[1]), { sessionId: 's1', kind: 'question' }, 'dismissal must not consume the click token');
	approval.resolve('allowed-once');
	await sleep(5);
	assert.deepEqual(dismissed, [questionTag, approvalTag]);
	ctx.dispose();
});

await test('the dismissal switch is opt-out and completion toasts never join it', async () => {
	const off = mount({ enabled: true, attentionGraceMs: 0, dismissResolvedAttention: false });
	const request = deferred();
	off.ctx.emit('approval/request', { agent: human, toolName: 'bash' }, () => request.promise);
	await sleep(15);
	assert.equal(off.shown.length, 1);
	assert.equal('tag' in off.shown[0], false);
	assert.equal('dismissible' in off.shown[0], false);
	request.resolve('allowed-once');
	await sleep(5);
	assert.deepEqual(off.dismissed, [], 'disabled auto-dismiss leaves the old notification alone');
	off.ctx.dispose();

	const on = mount({ enabled: true, attentionGraceMs: 0 });
	on.emit('turn/start', { turn: 1 }, 1000);
	on.emit('assistant/message', assistantEvent('完成了'), 2000);
	on.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3000);
	const task = deferred();
	on.ctx.emit('approval/request', { agent: human, toolName: 'bash' }, () => task.promise);
	await sleep(15);
	const completion = on.shown.find((item) => item.body.startsWith('已完成：'));
	const reminder = on.shown.find((item) => item.body.startsWith('需要授权：'));
	assert.equal(completion.dismissible, undefined);
	assert.equal('tag' in completion, false);
	assert.equal(reminder.dismissible, true);
	task.resolve('allowed-once');
	await sleep(5);
	assert.deepEqual(on.dismissed, [reminder.tag]);
	on.ctx.dispose();
});

await test('quickly answered or rejected requests fire and dismiss exactly once, only after a toast showed', async () => {
	const tracker = createAttentionTracker({ graceMs: 30 });
	let early = 0;
	const quick = deferred();
	tracker.watch({}, { enabled: true, kind: 'approval', onAttention: () => { early += 1; return { dismiss() { early += 100; } }; }, onResolved: () => { early += 10; } }, quick.promise);
	quick.resolve('fast');
	await sleep(45);
	assert.equal(early, 0, 'a request answered during the grace period never gets a toast or a dismissal');

	let handleA;
	let callsA = 0;
	const a = deferred();
	tracker.watch({}, { enabled: true, sessionId: 's1', kind: 'approval', onAttention: () => (handleA = { tag: 'dsh' + 'a'.repeat(12) }), onResolved: (handle) => { assert.equal(handle, handleA); callsA += 1; } }, a.promise);
	await sleep(45);
	a.resolve('allowed-once');
	await sleep(5);
	a.resolve('allowed-once');
	assert.equal(callsA, 1);
	assert.equal(handleA.tag, 'dsh' + 'a'.repeat(12));

	let callsB = 0;
	const b = deferred();
	tracker.watch({}, { enabled: true, sessionId: 's2', kind: 'question', onAttention: () => ({ tag: 'dsh' + 'b'.repeat(12) }), onResolved: () => { callsB += 1; } }, b.promise);
	await sleep(45);
	b.reject(new Error('cancelled'));
	await sleep(5);
	assert.equal(callsB, 1, 'a rejected/cancelled request also withdraws its stale reminder');
	tracker.dispose();
});

await test('quick automatic answers do not notify or suppress the completion toast', async () => {
	const { ctx, shown, emit } = mount({ enabled: true, suppressTurnEndAfterAsk: true });
	emit('turn/start', { turn: 1 }, 1000);
	ctx.emit('user-questions/request', { agent: human, questions: ['继续？'] }, () => Promise.resolve('pass'));
	ctx.emit('approval/request', { agent: human, toolName: 'bash' }, () => Promise.resolve('allowed-once'));
	await sleep(15);
	assert.equal(shown.length, 0);
	emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2000);
	assert.deepEqual(shown.map((item) => item.body), ['已完成：本轮没有文字回复']);
});

await test('the same question request object is tracked once; distinct approvals each notify', async () => {
	const { ctx, shown } = mount({ enabled: true });
	const first = deferred();
	const second = deferred();
	const question = { agent: human, questions: [{ question: '继续？' }] };
	ctx.emit('user-questions/request', question, () => first.promise);
	ctx.emit('user-questions/request', question, () => first.promise);
	const approvalA = { agent: human, toolName: 'bash' };
	ctx.emit('approval/request', approvalA, () => second.promise);
	ctx.emit('approval/request', approvalA, () => second.promise);
	const third = deferred();
	ctx.emit('approval/request', { agent: human, toolName: 'pwsh' }, () => third.promise);
	assert.equal(shown.length, 0);
	await sleep(15);
	assert.deepEqual(shown.map((item) => item.body), ['需要你确认：继续？', '需要授权：bash', '需要授权：pwsh']);
	first.resolve('pass');
	second.resolve('allowed-once');
	third.resolve('allowed-once');
});

await test('suppressTurnEndAfterAsk suppresses only after an attention toast was actually sent', async () => {
	const { ctx, shown, emit } = mount({ enabled: true, suppressTurnEndAfterAsk: true });
	const question = deferred();
	emit('turn/start', { turn: 1 }, 1000);
	ctx.emit('user-questions/request', { agent: human, questions: ['继续？'] }, () => question.promise);
	await sleep(15);
	assert.deepEqual(shown.map((item) => item.body), ['需要你确认：继续？']);
	question.resolve('继续');
	await sleep(1);
	emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2000);
	assert.deepEqual(shown.map((item) => item.body), ['需要你确认：继续？']);
});

await test('disabled attention notices neither track requests nor consume a toast', async () => {
	const { ctx, shown, runtime } = mount({ enabled: true, notifyOnQuestion: false, notifyOnApproval: false });
	const pending = deferred();
	ctx.emit('user-questions/request', { agent: human, questions: ['继续？'] }, () => pending.promise);
	ctx.emit('approval/request', { agent: human, toolName: 'bash' }, () => pending.promise);
	await sleep(15);
	assert.equal(shown.length, 0);
	assert.equal(runtime.attention.pendingCount, 0);
});

await test('an aborted request is cancelled before the grace timer fires', async () => {
	const { ctx, shown, runtime } = mount({ enabled: true, attentionGraceMs: 30 });
	const controller = new AbortController();
	const pending = deferred();
	ctx.emit('user-questions/request', { agent: human, signal: controller.signal, questions: ['继续？'] }, () => pending.promise);
	controller.abort();
	assert.equal(runtime.attention.pendingCount, 0);
	await sleep(45);
	assert.equal(shown.length, 0);
});

await test('unloading cancels pending attention timers and clears tokens', async () => {
	const { ctx, shown, emit, runtime } = mount({ enabled: true, attentionGraceMs: 30 }, { id: 's1', header: {} });
	const pending = deferred();
	emit('turn/start', { turn: 1 }, 1000);
	ctx.emit('approval/request', { agent: human, toolName: 'bash' }, () => pending.promise);
	assert.equal(runtime.attention.pendingCount, 1);
	ctx.dispose();
	assert.equal(runtime.attention.pendingCount, 0);
	await sleep(45);
	assert.equal(shown.length, 0);
});

await test('notifier writes escaped UTF-8 markup and a JSON sidecar', async () => {
	const calls = [];
	const recorder = (command, args) => {
		const markupIndex = args.indexOf('-Markup');
		const markupPath = markupIndex >= 0 ? args[markupIndex + 1] : '';
		calls.push({ command, args, markup: readFileSync(markupPath, 'utf8') });
		const child = {
			on(event, handler) {
				if (event === 'exit') queueMicrotask(() => handler(0, null));
			}
		};
		return child;
	};
	const notifier = createNotifier(normalizeConfig({}), {
		spawn: recorder,
		logger: () => {},
		scriptPath: join(scratch, 'notify.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-test')
	});
	notifier.notify({ title: 'T&T', body: '已完成：<b>' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.length, 1);
	assert.match(calls[0].markup, /<text id="1">T&amp;T<\/text>/);
	assert.match(calls[0].markup, /<text id="2">已完成：&lt;b&gt;<\/text>/);
	assert.equal(calls[0].args[0], '-NoProfile');
	notifier.notify({ title: 'T2', body: 'B2', duration: 'long', sound: 'reminder' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.length, 2);
	assert.match(calls[1].markup, /^<toast duration="long" activationType="protocol"/);
	assert.match(calls[1].markup, /<audio src="ms-winsoundevent:Notification\.Reminder" loop="false"\/><\/toast>$/);
	const files = readdirSync(join(scratch, 'spool-test'));
	const sidecars = files.filter((file) => file.endsWith('.json')).map((file) => JSON.parse(readFileSync(join(scratch, 'spool-test', file), 'utf8')));
	assert.equal(sidecars.length, 2);
	const styledSidecar = sidecars.find((item) => item.title === 'T2');
	assert.equal(styledSidecar.duration, 'long');
	assert.equal(styledSidecar.sound, 'reminder');
	notifier.dispose();
});

function fakeToastChild() {
	const handlers = new Map();
	return {
		on(event, handler) { handlers.set(event, handler); },
		emit(event, ...args) { const handler = handlers.get(event); if (handler) handler(...args); },
		kill() {}
	};
}

await test('notifier tags and holds an attention toast, then signals only that toast', async () => {
	const calls = [];
	const children = [];
	let spawnCalls = 0;
	const notifier = createNotifier(normalizeConfig({}), {
		spawn: (command, args) => { spawnCalls += 1; const child = fakeToastChild(); children.push(child); calls.push({ command, args }); return child; },
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		dismissScriptPath: join(scratch, 'lib', 'dismiss.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-dismiss')
	});
	const tag = 'dsh' + '1'.repeat(12);
	notifier.notify({ title: 'Approval', body: '需要授权：bash', duration: 'long', sound: 'reminder', tag, dismissible: true });
	assert.equal(calls.length, 1);
	assert.equal(notifier.inflight.size, 0, 'held attention helpers do not consume normal toast slots');
	assert.equal(notifier.heldChildren.size, 1);
	const arg = (name) => calls[0].args[calls[0].args.indexOf(name) + 1];
	assert.equal(arg('-Tag'), tag);
	assert.equal(arg('-Group'), ATTENTION_TOAST_GROUP);
	assert.equal(arg('-OwnerPid'), String(process.pid));
	const signalPath = arg('-DismissFile');
	assert.equal(existsSync(signalPath), false);
	assert.equal(notifier.dismissAttention(tag), true);
	assert.equal(readFileSync(signalPath, 'utf8'), 'dismiss\n');
	assert.equal(notifier.dismissAttention(tag), true, 'dismissal is idempotent');
	assert.equal(spawnCalls, 1, 'no fallback process is needed while the held helper receives the signal');
	children[0].emit('exit', 0, null);
	assert.equal(notifier.heldChildren.size, 0);
	assert.equal(notifier.dismissAttention(tag), false, 'a finished dismissal is retired');
	notifier.dispose();
});

await test('a request resolved before the toast is ready cancels it instead of showing then missing the dismissal', async () => {
	let releaseReady;
	const ready = new Promise((resolve) => { releaseReady = resolve; });
	let spawns = 0;
	const notifier = createNotifier(normalizeConfig({}), {
		ready: () => ready,
		spawn: () => { spawns += 1; return fakeToastChild(); },
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		dismissScriptPath: join(scratch, 'lib', 'dismiss.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-ready-dismiss')
	});
	const tag = 'dsh' + '2'.repeat(12);
	const queued = notifier.notifyWhenReady({ title: 'Approval', body: '需要授权：bash', tag, dismissible: true });
	assert.equal(notifier.dismissAttention(tag), true);
	releaseReady();
	assert.equal(await queued, true);
	assert.equal(spawns, 0, 'a pre-dismissed attention toast must never appear');
	notifier.dispose();
});

await test('an attention helper that exited early falls back to targeted history removal', async () => {
	const calls = [];
	const children = [];
	const spawnStub = (command, args) => { const child = fakeToastChild(); children.push(child); calls.push({ command, args }); return child; };
	const notifier = createNotifier(normalizeConfig({}), {
		spawn: spawnStub,
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		dismissScriptPath: join(scratch, 'lib', 'dismiss.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-fallback-dismiss')
	});
	const tag = 'dsh' + '3'.repeat(12);
	notifier.notify({ title: 'Approval', body: '需要授权：bash', tag, dismissible: true });
	children[0].emit('exit', 0, null);
	assert.equal(notifier.heldChildren.size, 0);
	assert.equal(notifier.dismissAttention(tag), true);
	assert.equal(calls.length, 2);
	const fallback = calls[1].args;
	const arg = (name) => fallback[fallback.indexOf(name) + 1];
	assert.equal(arg('-File'), join(scratch, 'lib', 'dismiss.ps1'));
	assert.equal(arg('-Tag'), tag);
	assert.equal(arg('-Group'), ATTENTION_TOAST_GROUP);
	assert.equal(arg('-AppId'), 'Dsh.TaskToastSummary.Notify');
	children[1].emit('exit', 0, null);
	assert.equal(notifier.dismissAttention(tag), false);
	notifier.dispose();
});

await test('notifier disposal kills held attention helpers and clears their timers', async () => {
	let kills = 0;
	const child = { on() {}, kill() { kills += 1; } };
	const notifier = createNotifier(normalizeConfig({}), {
		spawn: () => child,
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		dismissScriptPath: join(scratch, 'lib', 'dismiss.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-held-dispose')
	});
	const tag = 'dsh' + '4'.repeat(12);
	notifier.notify({ title: 'Approval', body: '需要授权：bash', tag, dismissible: true });
	assert.equal(notifier.heldChildren.size, 1);
	notifier.dispose();
	assert.equal(kills, 1);
	assert.equal(notifier.heldChildren.size, 0);
	assert.equal(notifier.dismissAttention(tag), false);
});

await test('notifier disposal kills work and ignores a late ready signal', async () => {
	let spawnCalls = 0;
	let kills = 0;
	const child = { on() {}, kill() { kills += 1; } };
	const active = createNotifier(normalizeConfig({}), {
		spawn: () => { spawnCalls += 1; return child; },
		logger: () => {},
		scriptPath: join(scratch, 'notify.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-dispose')
	});
	active.notify({ title: 'T', body: 'B' });
	assert.equal(active.inflight.size, 1);
	active.dispose();
	assert.equal(kills, 1);
	assert.equal(active.inflight.size, 0);
	active.notify({ title: 'T', body: 'B' });
	assert.equal(spawnCalls, 1, 'no notifications start after disposal');

	let release;
	const ready = new Promise((resolve) => { release = resolve; });
	let lateSpawns = 0;
	const waiting = createNotifier(normalizeConfig({}), {
		ready: () => ready,
		spawn: () => { lateSpawns += 1; return child; },
		logger: () => {},
		scriptPath: join(scratch, 'notify.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-ready')
	});
	const queued = waiting.notifyWhenReady({ title: 'T', body: 'late' });
	waiting.dispose();
	release();
	assert.equal(await queued, false);
	assert.equal(lateSpawns, 0, 'a ready promise resolving after unload must not notify');
});

function fakeDisplay(initial = 'normal') {
	let state = initial;
	const listeners = new Set();
	let releaseReady;
	const ready = new Promise((resolve) => { releaseReady = resolve; });
	let started = false;
	return {
		get state() { return state; },
		ready,
		start() {
			if (started) return;
			started = true;
			releaseReady();
		},
		onStateChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setState(next) {
			state = next;
			for (const listener of [...listeners]) listener(next);
		},
		dispose() { listeners.clear(); releaseReady(); },
	};
}

await test('fullscreen overlay uses a silent non-activating payload instead of a Windows toast', async () => {
	const calls = [];
	const children = [];
	const display = fakeDisplay('fullscreen');
	const notifier = createNotifier(normalizeConfig({ fullscreenOverlay: true, fullscreenOverlayMs: 4200, fullscreenOverlayCorner: 'bottom-right' }), {
		display,
		spawn: (command, args) => {
			const child = fakeToastChild();
			children.push(child);
			calls.push({ command, args });
			return child;
		},
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		overlayScriptPath: join(scratch, 'lib', 'overlay.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-overlay')
	});
	notifier.notify({ title: 'DSH 任务提醒', body: '已完成：测试', kind: 'completion' });
	assert.equal(calls.length, 1);
	const arg = (name) => calls[0].args[calls[0].args.indexOf(name) + 1];
	assert.equal(arg('-File'), join(scratch, 'lib', 'overlay.ps1'));
	assert.equal(calls[0].args.includes('-Markup'), false, 'the Windows toast helper must not run in overlay mode');
	const payload = JSON.parse(readFileSync(arg('-InputFile'), 'utf8'));
	assert.deepEqual(payload, {
		title: 'DSH 任务提醒',
		body: '已完成：测试',
		durationMs: 4200,
		corner: 'bottom-right',
		kind: 'completion'
	});
	assert.equal(notifier.inflight.size, 1);
	children[0].emit('exit', 0, null);
	assert.equal(notifier.inflight.size, 0);
	assert.equal(notifier.heldChildren.size, 0);
	notifier.dispose();
});

await test('exclusive full screen defers notifications until the desktop is usable', async () => {
	const calls = [];
	const display = fakeDisplay('exclusive');
	const notifier = createNotifier(normalizeConfig({ fullscreenOverlay: true }), {
		display,
		spawn: (command, args) => {
			const child = fakeToastChild();
			calls.push({ command, args, child });
			return child;
		},
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		overlayScriptPath: join(scratch, 'lib', 'overlay.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-exclusive')
	});
	notifier.notify({ title: 'T', body: 'exclusive completion', kind: 'completion' });
	assert.equal(calls.length, 0, 'no window is spawned over an exclusive game');
	assert.equal(notifier.deferred.length, 1);
	display.setState('normal');
	assert.equal(calls.length, 1, 'queued notification is delivered after returning to desktop');
	assert.equal(calls[0].args[calls[0].args.indexOf('-File') + 1], join(scratch, 'lib', 'notify.ps1'));
	assert.equal(notifier.deferred.length, 0);
	calls[0].child.emit('exit', 0, null);
	notifier.dispose();
});

await test('a pending attention overlay becomes a normal clickable reminder after the game exits', async () => {
	const calls = [];
	const display = fakeDisplay('fullscreen');
	const notifier = createNotifier(normalizeConfig({ fullscreenOverlay: true }), {
		display,
		spawn: (command, args) => {
			const child = fakeToastChild();
			calls.push({ command, args, child });
			return child;
		},
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		overlayScriptPath: join(scratch, 'lib', 'overlay.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-overlay-attention')
	});
	const tag = 'dsh' + '5'.repeat(12);
	notifier.notify({ title: 'Approval', body: '需要授权：bash', kind: 'approval', tag, dismissible: true });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].args.includes('-SignalFile'), true);
	const overlayPayload = JSON.parse(readFileSync(calls[0].args[calls[0].args.indexOf('-InputFile') + 1], 'utf8'));
	assert.equal(overlayPayload.kind, 'approval');
	calls[0].child.emit('exit', 0, null);
	assert.equal(calls.length, 1, 'still in full screen: no desktop toast yet');
	display.setState('normal');
	assert.equal(calls.length, 2, 'still pending after returning: issue the normal tagged toast');
	const toastArgs = calls[1].args;
	assert.equal(toastArgs[toastArgs.indexOf('-File') + 1], join(scratch, 'lib', 'notify.ps1'));
	assert.equal(toastArgs[toastArgs.indexOf('-Tag') + 1], tag);
	assert.equal(notifier.dismissAttention(tag), true);
	calls[1].child.emit('exit', 0, null);
	assert.equal(notifier.dismissAttention(tag), false);
	notifier.dispose();
});

await test('a deferred attention request cancelled in full screen never produces a toast', async () => {
	let spawns = 0;
	const display = fakeDisplay('exclusive');
	const notifier = createNotifier(normalizeConfig({ fullscreenOverlay: true }), {
		display,
		spawn: () => { spawns += 1; return fakeToastChild(); },
		logger: () => {},
		scriptPath: join(scratch, 'lib', 'notify.ps1'),
		overlayScriptPath: join(scratch, 'lib', 'overlay.ps1'),
		powershell: 'stub-powershell',
		payloadDir: join(scratch, 'spool-deferred-attention')
	});
	const tag = 'dsh' + '6'.repeat(12);
	notifier.notify({ title: 'Question', body: '需要确认：继续吗？', kind: 'question', tag, dismissible: true });
	assert.equal(notifier.deferred.length, 1);
	assert.equal(notifier.dismissAttention(tag), true);
	display.setState('normal');
	assert.equal(spawns, 0);
	assert.equal(notifier.deferred.length, 0);
	notifier.dispose();
});

await test('the foreground monitor publishes geometry state changes without touching a process', async () => {
	const stdout = new PassThrough();
	const handlers = new Map();
	let kills = 0;
	const child = {
		stdout,
		on(event, handler) { handlers.set(event, handler); },
		kill() { kills += 1; }
	};
	const monitor = createForegroundMonitor({
		shell: 'stub-powershell',
		script: join(scratch, 'lib', 'foreground-state.ps1'),
		spawnImpl: () => child,
		intervalMs: 700,
		startupTimeoutMs: 500,
	});
	const seen = [];
	monitor.onStateChange((state) => seen.push(state));
	monitor.start();
	stdout.write('normal\nfullscreen\n');
	await sleep(5);
	assert.equal(monitor.state, 'fullscreen');
	stdout.write('exclusive\n');
	await sleep(5);
	assert.equal(monitor.state, 'exclusive');
	assert.deepEqual(seen, ['fullscreen', 'exclusive']);
	monitor.dispose();
	assert.equal(kills, 1);
	assert.equal(monitor.state, 'exclusive');
});

await test('overlay helper is non-activating and click-through', () => {
	const overlay = readFileSync(new URL('../lib/overlay.ps1', import.meta.url), 'utf8');
	for (const marker of ['WS_EX_NOACTIVATE', 'WS_EX_TOOLWINDOW', 'WS_EX_TRANSPARENT', 'ShowWithoutActivation', 'WM_MOUSEACTIVATE', 'WM_NCHITTEST']) {
		assert.ok(overlay.includes(marker), `missing overlay protection: ${marker}`);
	}
	for (const forbidden of ['SetForegroundWindow(', 'SetFocus(', 'keybd_event(', 'AttachThreadInput(']) {
		assert.ok(!overlay.includes(forbidden), `overlay must not call ${forbidden}`);
	}
	const probe = readFileSync(new URL('../lib/foreground-state.ps1', import.meta.url), 'utf8');
	for (const forbidden of ['SetForegroundWindow(', 'SetFocus(', 'keybd_event(', 'AttachThreadInput(', 'SendMessage(', 'PostMessage(']) {
		assert.ok(!probe.includes(forbidden), `state probe must not call ${forbidden}`);
	}
});

await test('focus helper can start a fully closed DSH without duplicating a running one', () => {
	const source = readFileSync(new URL('../lib/focus-window.ps1', import.meta.url), 'utf8');
	assert.equal((source.match(/Start-Process/g) || []).length, 1, 'launch DSH at most once per click');
	assert.match(source, /Test-TargetProcessRunning \$targetExe/);
	assert.match(source, /\$launchSteps \+= 'process-running'/);
	assert.match(source, /\$steps \+= \$launchSteps/);
	assert.match(source, /window-timeout/);
	assert.match(source, /AddSeconds\(20\)/);
});

await test('navigation tokens are single-use and remain valid after the request settles', async () => {
	const tracker = createAttentionTracker({ graceMs: 0 });
	const pending = deferred();
	let token = '';
	tracker.watch({}, { enabled: true, sessionId: 'waiting', kind: 'approval', onAttention: (value) => { token = value; } }, pending.promise);
	await sleep(10);
	assert.equal(isAttentionToken(token), true);
	assert.deepEqual(tracker.consume(token), { sessionId: 'waiting', kind: 'approval' });
	assert.equal(tracker.consume(token), null, 'a consumed token cannot be replayed');
	let second = '';
	const other = deferred();
	tracker.watch({}, { enabled: true, sessionId: 'waiting-2', kind: 'question', onAttention: (value) => { second = value; } }, other.promise);
	await sleep(10);
	other.resolve('answered');
	await sleep(1);
	assert.deepEqual(tracker.consume(second), { sessionId: 'waiting-2', kind: 'question' }, 'a late click still opens the conversation that asked');
	pending.resolve('allowed-once');
	tracker.dispose();
});

await test('expired attention tokens cannot open a session', async () => {
	let clock = 1000;
	const tracker = createAttentionTracker({ graceMs: 0, ttlMs: 50, now: () => clock, createToken: () => 'a'.repeat(36) });
	const pending = deferred();
	tracker.watch({}, { enabled: true, sessionId: 'old-session', kind: 'question', onAttention: () => {} }, pending.promise);
	await sleep(10);
	clock += 100;
	assert.equal(tracker.consume('a'.repeat(36)), null);
	pending.resolve();
	tracker.dispose();
});

await test('click handoff offers without consuming and spends only on opened ack', async () => {
	const tracker = createAttentionTracker({ graceMs: 0 });
	const token = tracker.issueNavigation('session-waiting', 'question');
	const base = mkdtempSync(join(scratch, 'handoff-'));
	const clickDir = join(base, ATTENTION_CLICK_DIR);
	const legacy = join(base, 'attention-click.txt');
	mkdirSync(clickDir, { recursive: true });
	const file = join(clickDir, token + '.txt');
	writeFileSync(file, token + '\n');
	const handoff = createNavigationHandoff({ tracker, clickFile: legacy, clickDir, log: () => {}, now: () => 1000 });
	const poll = createAttentionClickHandler({ handoff });
	const ack = createAttentionClickAckHandler({ handoff });
	const headers = { [ATTENTION_CLICK_HEADER]: 'attention-click', [ATTENTION_CLICK_ACK_HEADER]: '1' };
	const post = { method: 'POST', headers };
	const grantId = attentionTokenDigest(token);

	assert.equal(invokePoll(poll, { method: 'GET', headers }).status, 405);
	assert.equal(invokePoll(poll, { method: 'POST', headers: {} }).status, 400);
	assert.equal(invokePoll(poll, { method: 'POST', headers: { [ATTENTION_CLICK_HEADER]: 'wrong' } }).status, 400);
	assert.equal(existsSync(file), true);

	const first = invokePoll(poll, post);
	assert.equal(first.status, 200);
	assert.deepEqual(first.json, {
		ok: true,
		target: { grantId, sessionId: 'session-waiting', kind: 'question' }
	});
	assert.equal(existsSync(file), true, 'offering a click must not consume it');
	assert.deepEqual(tracker.resolve(token), { sessionId: 'session-waiting', kind: 'question' });
	assert.deepEqual(invokePoll(poll, post).json, first.json, 'repeating the poll returns the same offer');

	assert.equal((await invokeAck(ack, { grantId, outcome: 'invalid' })).status, 400);
	assert.equal((await invokeAck(ack, { grantId: 'z'.repeat(64), outcome: 'opened' })).status, 400);
	assert.equal((await invokeAck(ack, { grantId, outcome: 'failed', message: 'x'.repeat(301) })).status, 400);
	assert.equal(existsSync(file), true);
	assert.notEqual(tracker.resolve(token), null);

	const opened = await invokeAck(ack, { grantId, outcome: 'opened' });
	assert.equal(opened.status, 200);
	assert.equal(opened.json.ok, true);
	assert.equal(existsSync(file), false);
	assert.equal(tracker.resolve(token), null);
	assert.deepEqual((await invokeAck(ack, { grantId, outcome: 'opened' })).json, {
		ok: true, already: true, outcome: 'opened'
	});

	writeFileSync(join(clickDir, 'malformed.txt'), 'not-a-token\n');
	writeFileSync(legacy, 'f'.repeat(36) + '\n');
	assert.deepEqual(invokePoll(poll, post).json, { ok: true, target: null });
	assert.equal(existsSync(join(clickDir, 'malformed.txt')), false);
	assert.equal(existsSync(legacy), false, 'unknown tokens must be discarded');
});

await test('ack endpoint rejects malformed bodies and missing intent without consuming', async () => {
	const tracker = createAttentionTracker({ graceMs: 0 });
	const token = tracker.issueNavigation('session-waiting', 'question');
	const dir = mkdtempSync(join(scratch, 'ack-'));
	const clickDir = join(dir, ATTENTION_CLICK_DIR);
	const file = join(clickDir, token + '.txt');
	mkdirSync(clickDir, { recursive: true });
	writeFileSync(file, token + '\n');
	const handoff = createNavigationHandoff({
		tracker, clickFile: join(dir, 'attention-click.txt'), clickDir, log: () => {}
	});
	const ack = createAttentionClickAckHandler({ handoff });
	const grantId = attentionTokenDigest(token);
	const headers = { [ATTENTION_CLICK_HEADER]: 'attention-click' };

	assert.equal(invokePoll(ack, { method: 'GET', headers }).status, 405);
	assert.equal((await invokeAckRaw(ack, '{}', { [ATTENTION_CLICK_HEADER]: '' })).status, 400);
	assert.equal((await invokeAckRaw(ack, '{not-json')).status, 400);
	assert.equal((await invokeAckRaw(ack, '[]')).status, 400);
	assert.equal((await invokeAckRaw(ack, JSON.stringify({
		grantId, outcome: 'failed', message: 'x'.repeat(5000)
	}))).status, 413);
	assert.equal((await invokeAck(ack, {
		grantId, outcome: 'failed', message: 'x'.repeat(301)
	})).status, 400);
	assert.equal((await invokeAck(ack, { grantId: 'not-a-grant', outcome: 'opened' })).status, 400);
	assert.equal((await invokeAck(ack, { grantId, outcome: 'maybe' })).status, 400);
	assert.equal(existsSync(file), true);
	assert.deepEqual(tracker.resolve(token), { sessionId: 'session-waiting', kind: 'question' });
});

await test('an old Client still gets the one-shot compatibility behavior', () => {
	const tracker = createAttentionTracker({ graceMs: 0 });
	const token = tracker.issueNavigation('legacy-session', 'approval');
	const dir = mkdtempSync(join(scratch, 'legacy-'));
	const clickDir = join(dir, ATTENTION_CLICK_DIR);
	const legacy = join(dir, 'attention-click.txt');
	mkdirSync(clickDir, { recursive: true });
	const file = join(clickDir, token + '.txt');
	writeFileSync(file, token + '\n');
	const handoff = createNavigationHandoff({ tracker, clickFile: legacy, clickDir, log: () => {} });
	const poll = createAttentionClickHandler({ handoff });
	const post = { method: 'POST', headers: { [ATTENTION_CLICK_HEADER]: 'attention-click' } };
	const target = invokePoll(poll, post).json.target;
	assert.equal(target.sessionId, 'legacy-session');
	assert.equal(existsSync(file), false);
	assert.equal(tracker.resolve(token), null);
	assert.deepEqual(invokePoll(poll, post).json, { ok: true, target: null });
});

await test('failed navigation keeps its click, backs off, and lets later clicks pass', async () => {
	let clock = 1000;
	const tracker = createAttentionTracker({ graceMs: 0 });
	const firstToken = tracker.issueNavigation('session-one', 'question');
	const secondToken = tracker.issueNavigation('session-two', 'approval');
	const dir = mkdtempSync(join(scratch, 'queue-'));
	const clickDir = join(dir, ATTENTION_CLICK_DIR);
	const legacy = join(dir, 'attention-click.txt');
	mkdirSync(clickDir, { recursive: true });
	const firstFile = join(clickDir, firstToken + '.txt');
	const secondFile = join(clickDir, secondToken + '.txt');
	writeFileSync(firstFile, firstToken + '\n');
	writeFileSync(secondFile, secondToken + '\n');
	utimesSync(firstFile, 900, 900);
	utimesSync(secondFile, 901, 901);
	const handoff = createNavigationHandoff({
		tracker, clickFile: legacy, clickDir, now: () => clock, log: () => {}
	});
	const poll = createAttentionClickHandler({ handoff });
	const ack = createAttentionClickAckHandler({ handoff });
	const post = {
		method: 'POST',
		headers: { [ATTENTION_CLICK_HEADER]: 'attention-click', [ATTENTION_CLICK_ACK_HEADER]: '1' }
	};

	const first = invokePoll(poll, post).json.target;
	assert.equal(first.sessionId, 'session-one');
	const failed = await invokeAck(ack, {
		grantId: first.grantId, outcome: 'failed', message: 'sessions.retain: unknown session session-one'
	});
	assert.equal(failed.json.ok, true);
	assert.equal(existsSync(firstFile), true);
	assert.notEqual(tracker.resolve(firstToken), null);

	const second = invokePoll(poll, post).json.target;
	assert.equal(second.sessionId, 'session-two', 'a failed click in backoff must not block newer clicks');
	assert.equal((await invokeAck(ack, { grantId: second.grantId, outcome: 'opened' })).json.ok, true);
	assert.equal(existsSync(secondFile), false);
	assert.equal(tracker.resolve(secondToken), null);

	assert.deepEqual(invokePoll(poll, post).json, { ok: true, target: null });
	clock = 2000;
	const retried = invokePoll(poll, post).json.target;
	assert.equal(retried.sessionId, 'session-one', 'the retained click becomes available after backoff');
	assert.equal((await invokeAck(ack, { grantId: retried.grantId, outcome: 'opened' })).json.ok, true);
	assert.equal(existsSync(firstFile), false);
	assert.equal(tracker.resolve(firstToken), null);
});

await test('navigation tokens persist across tracker restarts without storing the raw token', () => {
	const dir = mkdtempSync(join(scratch, 'tokens-'));
	const first = createAttentionTracker({ graceMs: 0, tokenDir: dir });
	const token = first.issueNavigation('persisted-session', 'completion');
	const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
	assert.equal(files.length, 1);
	assert.equal(files[0], attentionTokenDigest(token) + '.json');
	const stored = readFileSync(join(dir, files[0]), 'utf8');
	assert.equal(stored.includes(token), false, 'persisted records must not contain the raw capability');
	assert.equal(JSON.parse(stored).sessionId, 'persisted-session');
	first.dispose();

	const second = createAttentionTracker({ graceMs: 0, tokenDir: dir });
	assert.deepEqual(second.resolve(token), { sessionId: 'persisted-session', kind: 'completion' });
	assert.deepEqual(second.consume(token), { sessionId: 'persisted-session', kind: 'completion' });
	assert.equal(readdirSync(dir).filter((name) => name.endsWith('.json')).length, 0);
	second.dispose();

	let clock = 1000;
	const expiringDir = mkdtempSync(join(scratch, 'tokens-expiring-'));
	const expiring = createAttentionTracker({ graceMs: 0, ttlMs: 50, tokenDir: expiringDir, now: () => clock });
	const expiredToken = expiring.issueNavigation('expired-session', 'question');
	clock += 100;
	expiring.dispose();
	const restored = createAttentionTracker({ graceMs: 0, tokenDir: expiringDir, now: () => clock });
	assert.equal(restored.resolve(expiredToken), null);
	assert.equal(readdirSync(expiringDir).filter((name) => name.endsWith('.json')).length, 0);
	restored.dispose();
});

await test('the Host registers both navigation routes and persists in the configured data directory', async () => {
	const ctx = makeCtx();
	const registrations = [];
	const routeDisposers = [];
	ctx.inject = (names, callback) => {
		assert.deepEqual(names, ['webServer']);
		callback({
			effect(fn) {
				const dispose = fn();
				if (typeof dispose === 'function') routeDisposers.push(dispose);
				return dispose;
			},
			webServer: {
				register(route) {
					registrations.push(route);
					return () => {};
				}
			}
		});
	};
	const shown = [];
	const runtime = apply(ctx, {
		enabled: true,
		focusOnClick: true,
		attentionGraceMs: 0,
		log: false
	}, {
		notifier: {
			notifyWhenReady(input) { shown.push(input); return Promise.resolve(true); },
			dispose() {}
		},
		registerBrand: () => Promise.resolve(true),
		registerClick: () => Promise.resolve(true)
	});
	assert.equal(registrations.length, 2);
	const pollRoute = registrations.find((route) => route.path === ATTENTION_CLICK_PATH);
	const ackRoute = registrations.find((route) => route.path === ATTENTION_CLICK_ACK_PATH);
	assert.ok(pollRoute && ackRoute, 'both navigation routes must be registered');
	assert.equal(pollRoute.kind, 'exact');
	assert.equal(ackRoute.kind, 'exact');
	assert.equal(pollRoute.auth, 'anonymous');
	assert.equal(ackRoute.auth, 'anonymous');

	const token = runtime.attention.issueNavigation('integration-session', 'completion');
	const pluginDir = join(scratch, 'dsh-task-toast-summary');
	const tokenDir = join(pluginDir, 'navigation-tokens');
	const tokenFile = join(tokenDir, attentionTokenDigest(token) + '.json');
	assert.equal(existsSync(tokenFile), true, 'the running plugin must persist issued tokens');
	const clickDir = join(pluginDir, ATTENTION_CLICK_DIR);
	mkdirSync(clickDir, { recursive: true });
	const clickFile = join(clickDir, token + '.txt');
	writeFileSync(clickFile, token + '\n');
	const post = {
		method: 'POST',
		headers: { [ATTENTION_CLICK_HEADER]: 'attention-click', [ATTENTION_CLICK_ACK_HEADER]: '1' }
	};

	const target = invokePoll(pollRoute.handler, post).json.target;
	assert.deepEqual(target, {
		grantId: attentionTokenDigest(token), sessionId: 'integration-session', kind: 'completion'
	});
	assert.equal(existsSync(clickFile), true);
	const acked = await invokeAck(ackRoute.handler, { grantId: target.grantId, outcome: 'opened' });
	assert.equal(acked.json.ok, true);
	assert.equal(existsSync(clickFile), false);
	assert.equal(existsSync(tokenFile), false);
	assert.equal(runtime.attention.resolve(token), null);
	assert.equal(shown.length, 0);
	for (const dispose of routeDisposers) dispose();
	ctx.dispose();
});

await test('Client polls when visible without focus and acknowledges only after navigation', async () => {
	const grantId = '1'.repeat(64);
	const opened = [];
	const saved = captureToastClientGlobals();
	let harness;
	try {
		harness = await createToastClientHarness({
			fetchImpl: async (url) => {
				if (url === ATTENTION_CLICK_PATH) {
					return { ok: true, json: async () => ({ ok: true, target: { sessionId: 'session-waiting', kind: 'approval', grantId } }) };
				}
				if (url === ATTENTION_CLICK_ACK_PATH) return { ok: true, json: async () => ({ ok: true }) };
				return { ok: false, json: async () => ({}) };
			},
			openSession: async (id) => { opened.push(id); }
		});
		const pollRequest = harness.requests.find((request) => request.url === ATTENTION_CLICK_PATH);
		const ackRequest = harness.requests.find((request) => request.url === ATTENTION_CLICK_ACK_PATH);
		assert.equal(harness.document.hasFocus, undefined, 'the Client must not depend on document.hasFocus');
		assert.equal(pollRequest.options.headers['X-DSH-Task-Toast-Summary'], 'attention-click');
		assert.equal(pollRequest.options.headers['X-DSH-Task-Toast-Summary-Ack'], '1');
		assert.deepEqual(opened, ['session-waiting']);
		assert.deepEqual(JSON.parse(ackRequest.options.body), { grantId, outcome: 'opened' });
		assert.deepEqual([...harness.listeners.keys()].sort(), [
			'document:visibilitychange', 'window:focus', 'window:pageshow'
		]);
		const finished = harness.finish();
		assert.ok(finished.intervalClears >= 1);
		assert.equal(harness.listeners.size, 0, 'client listeners must be removed on unload');
		harness = null;
	} finally {
		if (harness) harness.finish();
		restoreToastClientGlobals(saved);
	}
});

await test('Client retries an unknown-session open and keeps the click until success', async () => {
	const grantId = '2'.repeat(64);
	const saved = captureToastClientGlobals();
	let harness;
	let openCalls = 0;
	try {
		harness = await createToastClientHarness({
			fetchImpl: async (url) => {
				if (url === ATTENTION_CLICK_PATH) {
					return { ok: true, json: async () => ({ ok: true, target: { sessionId: 'session-waiting', kind: 'question', grantId } }) };
				}
				if (url === ATTENTION_CLICK_ACK_PATH) return { ok: true, json: async () => ({ ok: true }) };
				return { ok: false, json: async () => ({}) };
			},
			openSession: async () => {
				openCalls += 1;
				if (openCalls === 1) throw new Error('sessions.retain: unknown session session-waiting');
			}
		});
		assert.equal(openCalls, 1);
		const firstAcks = harness.requests
			.filter((request) => request.url === ATTENTION_CLICK_ACK_PATH)
			.map((request) => JSON.parse(request.options.body));
		assert.deepEqual(firstAcks, [{ grantId, outcome: 'failed', message: 'sessions.retain: unknown session session-waiting' }]);
		assert.equal(harness.requests.filter((request) => request.url === ATTENTION_CLICK_PATH).length, 1);
		assert.match(harness.warnings.join('\n'), /unknown session session-waiting/);

		await harness.poll();
		assert.equal(openCalls, 1, 'retry backoff must be honored');
		harness.clock.value += 500;
		await harness.poll();
		assert.equal(openCalls, 2);
		const ackBodies = harness.requests
			.filter((request) => request.url === ATTENTION_CLICK_ACK_PATH)
			.map((request) => JSON.parse(request.options.body));
		assert.equal(ackBodies.length, 2);
		assert.deepEqual(ackBodies[1], { grantId, outcome: 'opened' });
		assert.equal(harness.requests.filter((request) => request.url === ATTENTION_CLICK_PATH).length, 1);
	} finally {
		if (harness) harness.finish();
		restoreToastClientGlobals(saved);
	}
});

await test('Client retries a lost success acknowledgement without opening the session again', async () => {
	const grantId = '3'.repeat(64);
	const saved = captureToastClientGlobals();
	let harness;
	let openCalls = 0;
	let ackCalls = 0;
	try {
		harness = await createToastClientHarness({
			fetchImpl: async (url) => {
				if (url === ATTENTION_CLICK_PATH) {
					return { ok: true, json: async () => ({ ok: true, target: { sessionId: 'session-waiting', kind: 'approval', grantId } }) };
				}
				if (url === ATTENTION_CLICK_ACK_PATH) {
					ackCalls += 1;
					if (ackCalls === 1) return { ok: false, status: 503, json: async () => ({ ok: false }) };
					return { ok: true, json: async () => ({ ok: true }) };
				}
				return { ok: false, json: async () => ({}) };
			},
			openSession: async () => { openCalls += 1; }
		});
		assert.equal(openCalls, 1);
		assert.equal(ackCalls, 1);
		assert.match(harness.warnings.join('\n'), /acknowledgement failed/);
		await harness.poll();
		assert.equal(ackCalls, 1, 'the acknowledgement backoff must be honored');
		harness.clock.value += 2000;
		await harness.poll();
		assert.equal(ackCalls, 2);
		assert.equal(openCalls, 1, 'a lost success ack must never reopen the session');
	} finally {
		if (harness) harness.finish();
		restoreToastClientGlobals(saved);
	}
});

await test('Client waits for page visibility before polling', async () => {
	const grantId = '4'.repeat(64);
	const opened = [];
	const saved = captureToastClientGlobals();
	let harness;
	try {
		harness = await createToastClientHarness({
			visibility: 'hidden',
			fetchImpl: async (url) => {
				if (url === ATTENTION_CLICK_PATH) {
					return { ok: true, json: async () => ({ ok: true, target: { sessionId: 'session-waiting', kind: 'question', grantId } }) };
				}
				if (url === ATTENTION_CLICK_ACK_PATH) return { ok: true, json: async () => ({ ok: true }) };
				return { ok: false, json: async () => ({}) };
			},
			openSession: async (id) => { opened.push(id); }
		});
		assert.equal(harness.requests.length, 0);
		harness.document.visibilityState = 'visible';
		await harness.event('document:visibilitychange');
		assert.equal(harness.requests.length, 2);
		assert.deepEqual(opened, ['session-waiting']);
	} finally {
		if (harness) harness.finish();
		restoreToastClientGlobals(saved);
	}
});

console.log(`\n${passed} checks passed.`);
