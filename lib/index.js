/**
 * dsh-task-toast-summary - Host half.
 *
 * Windows toast notifications for DeepSeek Harness Desktop:
 *   - a turn finished          -> "已完成：<本轮最后一条回复的摘要>"
 *   - the model asked a question -> "需要你确认：<问题>"
 *   - the model asked for approval -> "需要授权：<工具>"
 *
 * The plugin is a pure observer. Both request events are waterfalls: every
 * listener always calls next() and never returns an outcome, so approvals and
 * questions keep their original execution path.
 *
 * Listeners use { global: true } to bypass the agent-scope filter, but stay on
 * the plugin's own ctx so Cordis removes them when this plugin reloads. Owning
 * them on ctx.root would leave duplicate listeners behind after an update.
 */

import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	ATTENTION_CLICK_ACK_PATH,
	ATTENTION_CLICK_DIR,
	ATTENTION_CLICK_FILE,
	ATTENTION_CLICK_PATH,
	createAttentionTracker,
	isAttentionToken
} from './attention.js';
import { createForegroundMonitor } from './display-state.js';
import {
	createAttentionClickAckHandler,
	createAttentionClickHandler,
	createNavigationHandoff
} from './navigation-handoff.js';

/** Loader identity; mirrors package.json's `name`. */
export const name = 'dsh-task-toast-summary';

/** No hard service dependency: the plugin must activate in any profile. */
export const inject = [];

const DEFAULT_CONFIG = {
	enabled: true,
	notifyOnTurnEnd: true,
	notifyOnQuestion: true,
	notifyOnApproval: true,
	/** One toast per turn: suppress the completion toast after an ask. */
	suppressTurnEndAfterAsk: false,
	/** Max characters of the assistant reply kept in the toast body. */
	summaryChars: 80,
	/** Max characters of a question / tool name kept in the toast body. */
	detailChars: 60,
	/** Wait this long for an automatic answer; toast only if the request still waits for a human. */
	attentionGraceMs: 1500,
	/** Windows toast display time; "long" stays on screen longer than the default "short". */
	completionDuration: 'short',
	attentionDuration: 'long',
	/** Built-in Windows toast sound key, or "silent". */
	completionSound: 'default',
	attentionSound: 'reminder',
	/** Close a pending-question/approval toast once its request has been handled in DSH. */
	dismissResolvedAttention: true,
	/** In a borderless/windowed full-screen foreground app, show a non-activating overlay instead of a toast. */
	fullscreenOverlay: false,
	fullscreenOverlayMs: 6000,
	fullscreenOverlayCorner: 'top-right',
	/** Sender name shown by Windows; also the AppUserModelID display name. */
	title: 'DSH 任务提醒',
	appId: 'Dsh.TaskToastSummary.Notify',
	registerAppId: true,
	focusOnClick: true,
	icon: '',
	timeoutMs: 15000,
	maxConcurrent: 3,
	log: true,
	probe: false
};

const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
const ACTIVATION_PROTOCOL = 'dsh-task-toast-summary';
const PROTOCOL_LAUNCH = `${ACTIVATION_PROTOCOL}://focus`;
const PROTOCOL_ATTENTION = `${ACTIVATION_PROTOCOL}://attention?id=`;
/** Windows toast group shared by attention reminders so they can be removed individually. */
export const ATTENTION_TOAST_GROUP = 'dsh-task-toast-summary';
const DATA_DIR_NAME = 'dsh-task-toast-summary';
const PS_ENV = 'DSH_TASK_TOAST_SUMMARY_PS';
const LOG_LIMIT_BYTES = 256 * 1024;
const SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SPOOL_MAX_FILES = 300;
const MAX_PENDING = 64;
const ELLIPSIS = '\u2026';

const NO_SUMMARY = '\u672c\u8f6e\u6ca1\u6709\u6587\u5b57\u56de\u590d'; // 本轮没有文字回复
const NO_DETAIL = '\u8bf7\u56de\u5230 DSH \u67e5\u770b'; // 请回到 DSH 查看
const PREFIX_DONE = '\u5df2\u5b8c\u6210\uff1a'; // 已完成：
const PREFIX_ASK = '\u9700\u8981\u4f60\u786e\u8ba4\uff1a'; // 需要你确认：
const PREFIX_APPROVAL = '\u9700\u8981\u6388\u6743\uff1a'; // 需要授权：

/** Windows system sounds that can be named by a toast's <audio> element. */
const TOAST_SOUNDS = {
	default: 'ms-winsoundevent:Notification.Default',
	im: 'ms-winsoundevent:Notification.IM',
	mail: 'ms-winsoundevent:Notification.Mail',
	reminder: 'ms-winsoundevent:Notification.Reminder',
	sms: 'ms-winsoundevent:Notification.SMS'
};

function boolAt(config, key) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	return typeof config[key] === 'boolean' ? config[key] : DEFAULT_CONFIG[key];
}

function numberAt(config, key, min, max) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = config[key];
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CONFIG[key];
	return Math.min(max, Math.max(min, raw));
}

function stringAt(config, key) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = config[key];
	return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : DEFAULT_CONFIG[key];
}

function durationAt(config, key) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = typeof config[key] === 'string' ? config[key].trim().toLowerCase() : '';
	return raw === 'short' || raw === 'long' ? raw : DEFAULT_CONFIG[key];
}

function soundAt(config, key) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = typeof config[key] === 'string' ? config[key].trim().toLowerCase() : '';
	return raw === 'silent' || Object.prototype.hasOwnProperty.call(TOAST_SOUNDS, raw) ? raw : DEFAULT_CONFIG[key];
}

function cornerAt(config) {
	const raw = config !== null && typeof config === 'object' && typeof config.fullscreenOverlayCorner === 'string'
		? config.fullscreenOverlayCorner.trim().toLowerCase()
		: '';
	return ['top-right', 'top-left', 'bottom-right', 'bottom-left'].includes(raw) ? raw : DEFAULT_CONFIG.fullscreenOverlayCorner;
}

/** Normalize a hand-edited patch row into the exact values the runtime uses. */
export function normalizeConfig(config) {
	const source = config === null || typeof config !== 'object' ? {} : config;
	return {
		enabled: boolAt(source, 'enabled'),
		notifyOnTurnEnd: boolAt(source, 'notifyOnTurnEnd'),
		notifyOnQuestion: boolAt(source, 'notifyOnQuestion'),
		notifyOnApproval: boolAt(source, 'notifyOnApproval'),
		suppressTurnEndAfterAsk: boolAt(source, 'suppressTurnEndAfterAsk'),
		summaryChars: numberAt(source, 'summaryChars', 20, 180),
		detailChars: numberAt(source, 'detailChars', 20, 180),
		attentionGraceMs: Math.floor(numberAt(source, 'attentionGraceMs', 0, 10000)),
		completionDuration: durationAt(source, 'completionDuration'),
		attentionDuration: durationAt(source, 'attentionDuration'),
		completionSound: soundAt(source, 'completionSound'),
		attentionSound: soundAt(source, 'attentionSound'),
		dismissResolvedAttention: boolAt(source, 'dismissResolvedAttention'),
		fullscreenOverlay: boolAt(source, 'fullscreenOverlay'),
		fullscreenOverlayMs: Math.floor(numberAt(source, 'fullscreenOverlayMs', 2000, 15000)),
		fullscreenOverlayCorner: cornerAt(source),
		title: stringAt(source, 'title'),
		appId: stringAt(source, 'appId'),
		registerAppId: boolAt(source, 'registerAppId'),
		focusOnClick: boolAt(source, 'focusOnClick'),
		icon: typeof source.icon === 'string' ? source.icon.trim() : DEFAULT_CONFIG.icon,
		timeoutMs: numberAt(source, 'timeoutMs', 1000, 120000),
		maxConcurrent: Math.max(1, Math.floor(numberAt(source, 'maxConcurrent', 1, 16))),
		log: boolAt(source, 'log'),
		probe: boolAt(source, 'probe')
	};
}

/** A 15-character Windows toast tag bound to one single-use attention token. */
export function toastTagForAttention(token) {
	return isAttentionToken(token) ? `dsh${token.slice(0, 12)}` : undefined;
}

/** Collapse whitespace and cut a text block to a notification-sized preview. */
export function preview(text, limit = DEFAULT_CONFIG.summaryChars) {
	const flat = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
	const chars = Array.from(flat);
	if (chars.length <= limit) return flat;
	return chars.slice(0, Math.max(0, limit - 1)).join('') + ELLIPSIS;
}

/** Join the text blocks of a message; ignore tool calls and reasoning. */
export function textOfMessage(message) {
	if (message === null || typeof message !== 'object') return '';
	if (!Array.isArray(message.content)) return '';
	const parts = [];
	for (const block of message.content) {
		if (block === null || typeof block !== 'object') continue;
		if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
	}
	return parts.join('\n').trim();
}

/** The toast body for a completed turn. */
export function completionBody(summary, limit = DEFAULT_CONFIG.summaryChars) {
	return PREFIX_DONE + (preview(summary, limit) || NO_SUMMARY);
}

/** Best-effort question preview; no guessing when the field is unknown. */
export function questionBody(request, limit = DEFAULT_CONFIG.detailChars) {
	if (request === null || typeof request !== 'object') return PREFIX_ASK;
	const questions = Array.isArray(request.questions) ? request.questions : [];
	const texts = [];
	for (const item of questions) {
		if (typeof item === 'string') { texts.push(item); continue; }
		if (item === null || typeof item !== 'object') continue;
		for (const key of ['question', 'prompt', 'text', 'title']) {
			if (typeof item[key] === 'string' && item[key].trim().length > 0) { texts.push(item[key]); break; }
		}
	}
	return PREFIX_ASK + (preview(texts.join(' / '), limit) || NO_DETAIL);
}

function approvalReason(request) {
	const display = request.displayReason;
	if (display !== null && typeof display === 'object' && !Array.isArray(display)) {
		for (const key of ['zh', 'en']) {
			if (typeof display[key] === 'string' && display[key].trim().length > 0) return display[key].trim();
		}
		for (const value of Object.values(display)) {
			if (typeof value === 'string' && value.trim().length > 0) return value.trim();
		}
	}
	return typeof request.reason === 'string' ? request.reason.trim() : '';
}

/** Best-effort approval preview: tool name plus DSH's human-readable reason, never command arguments. */
export function approvalBody(request, limit = DEFAULT_CONFIG.detailChars) {
	if (request === null || typeof request !== 'object') return PREFIX_APPROVAL;
	let tool = '';
	for (const key of ['toolName', 'tool', 'name']) {
		if (typeof request[key] === 'string' && request[key].trim().length > 0) { tool = request[key]; break; }
	}
	const reason = approvalReason(request);
	const detail = [tool.trim(), reason].filter((part) => part.length > 0).join(' · ');
	return PREFIX_APPROVAL + (preview(detail, limit) || NO_DETAIL);
}

function dataDir() {
	const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0
		? process.env.DSH_HOME.trim()
		: join(homedir(), '.dsh');
	return join(home, DATA_DIR_NAME);
}

function makeLogger(enabled) {
	if (!enabled) return () => {};
	let path;
	try {
		const dir = dataDir();
		mkdirSync(dir, { recursive: true });
		path = join(dir, 'log.ndjson');
	} catch {
		return () => {};
	}
	return (level, message, extra) => {
		try {
			const info = statSync(path, { throwIfNoEntry: false });
			if (info !== undefined && info !== null && info.size > LOG_LIMIT_BYTES) {
				const backup = `${path}.1`;
				try { unlinkSync(backup); } catch { /* no previous backup */ }
				try { renameSync(path, backup); } catch { /* another writer rotated it */ }
			}
			appendFileSync(path, `${JSON.stringify({ ts: Date.now(), level, message, ...(extra === undefined ? {} : { extra }) })}\n`, 'utf8');
		} catch {
			/* diagnostics must never break a notification */
		}
	};
}

export function packageRoot() {
	return dirname(dirname(fileURLToPath(import.meta.url)));
}

export function scriptPath() {
	return join(packageRoot(), 'lib', 'notify.ps1');
}

export function powershellPath(configured) {
	const override = typeof configured === 'string' && configured.trim().length > 0
		? configured.trim()
		: (typeof process.env[PS_ENV] === 'string' && process.env[PS_ENV].trim().length > 0 ? process.env[PS_ENV].trim() : '');
	if (override.length > 0) return override;
	const root = typeof process.env.SystemRoot === 'string' && process.env.SystemRoot.length > 0 ? process.env.SystemRoot : 'C:\\Windows';
	return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** True for a live child session: those must not spam the user. */
export function isSubagentSession(session) {
	const header = session === null || session === undefined ? undefined : session.header;
	if (header === null || header === undefined) return false;
	// parentSession is also present on side conversations, rewinds, and older
	// ordinary forks. Only the recorded origin classifies a live subagent.
	return header.origin === 'subagent';
}

/** Autodetect the Harness icon from process arguments and conventional paths. */
export function harnessIconPath() {
	const candidates = [];
	const push = (value) => {
		if (typeof value === 'string' && value.trim().length > 0) candidates.push(value.trim());
	};
	push(process.env.DSH_TASK_TOAST_SUMMARY_ICON);
	if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR.trim().length > 0) {
		push(join(process.env.DSH_INSTALL_DIR.trim(), 'resources', 'icon.png'));
	}
	push(join(dirname(process.execPath), 'resources', 'icon.png'));
	for (const arg of process.argv) {
		if (typeof arg !== 'string') continue;
		const at = arg.toLowerCase().indexOf('app.asar');
		if (at < 0) continue;
		const root = arg.slice(0, at);
		push(join(root, 'resources', 'icon.png'));
		push(join(root, 'app.asar.unpacked', 'resources', 'icon.png'));
	}
	for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
		if (typeof base === 'string' && base.length > 0) {
			push(join(base, 'DeepSeek Harness', 'resources', 'icon.png'));
			push(join(base, 'dsh', 'resources', 'icon.png'));
		}
	}
	for (const base of [packageRoot(), dirname(fileURLToPath(import.meta.url))]) {
		let dir = base;
		for (let depth = 0; depth < 6; depth++) {
			candidates.push(join(dir, 'resources', 'icon.png'));
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	for (const candidate of candidates) {
		try {
			if (existsSync(candidate)) return candidate;
		} catch { /* keep looking */ }
	}
	return '';
}

function runPowerShellAsync(script, onSuccess, onFailure) {
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
				stdio: 'ignore',
				windowsHide: true
			});
		} catch (error) {
			onFailure(error);
			resolve(false);
			return;
		}
		let settled = false;
		const finish = (ok, error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (ok) onSuccess();
			else onFailure(error);
			resolve(ok);
		};
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* already gone */ }
			finish(false, new Error('PowerShell registration timed out'));
		}, 15000);
		if (typeof timer.unref === 'function') timer.unref();
		child.on('error', (error) => finish(false, error));
		child.on('exit', (code) => finish(code === 0, new Error(`PowerShell exited with code ${String(code)}`)));
	});
}

const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;

/** Register the AppUserModelID so Windows shows our sender name, not PowerShell. */
export function scheduleBrand(appId, icon, displayName, libDir, log = () => {}) {
	if (process.platform !== 'win32' || typeof appId !== 'string' || appId.trim().length === 0) return Promise.resolve(false);
	const name = typeof displayName === 'string' && displayName.trim().length > 0 ? displayName.trim() : DEFAULT_CONFIG.title;
	const resolvedIcon = typeof icon === 'string' && icon.trim().length > 0 ? icon.trim() : harnessIconPath();
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + ${psQuote(appId)}`,
		'if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }',
		`New-ItemProperty -Path $key -Name 'DisplayName' -Value ${psQuote(name)} -PropertyType String -Force | Out-Null`,
		resolvedIcon.length > 0
			? `New-ItemProperty -Path $key -Name 'IconUri' -Value ${psQuote(resolvedIcon)} -PropertyType String -Force | Out-Null`
			: '$null',
		typeof libDir === 'string' && libDir.trim().length > 0
			? `New-ItemProperty -Path $key -Name 'DshWinNotifyLibDir' -Value ${psQuote(libDir.trim())} -PropertyType String -Force | Out-Null`
			: '$null',
		"Write-Output 'ok'"
	].join('; ');
	return runPowerShellAsync(script, () => {
		log('info', 'dsh-task-toast-summary: app id registered', { appId, icon: resolvedIcon });
	}, (error) => {
		log('warn', 'dsh-task-toast-summary: app id registration failed', { appId, error: String((error && error.message) || error) });
	});
}

/** Register the URL protocol used when a toast banner is clicked. */
export function scheduleClickToFocus(libDir, targetDir, protocol, log = () => {}, targetExecutable = process.execPath) {
	if (process.platform !== 'win32') return Promise.resolve(true);
	try {
		mkdirSync(targetDir, { recursive: true });
		for (const file of ['focus-window.ps1', 'focus-launcher.vbs']) {
			const from = join(libDir, file);
			if (existsSync(from)) cpSync(from, join(targetDir, file));
		}
	} catch (error) {
		log('warn', 'dsh-task-toast-summary: could not stage the click handler', { error: String(error) });
		return Promise.resolve(false);
	}
	const launcher = join(targetDir, 'focus-launcher.vbs');
	if (!existsSync(launcher)) {
		log('warn', 'dsh-task-toast-summary: click launcher missing');
		return Promise.resolve(false);
	}
	const icon = harnessIconPath();
	const target = typeof targetExecutable === 'string' && targetExecutable.trim().length > 0
		? targetExecutable.trim()
		: process.execPath;
	const data = dirname(targetDir);
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$key = 'HKCU:\\Software\\Classes\\${protocol}'`,
		'if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }',
		`Set-ItemProperty -Path $key -Name '(default)' -Value ${psQuote('URL:DSH Task Toast Summary Focus Protocol')}`,
		"New-ItemProperty -Path $key -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null",
		`New-ItemProperty -Path $key -Name 'DshWinNotifyLibDir' -Value ${psQuote(targetDir)} -PropertyType String -Force | Out-Null`,
		`New-ItemProperty -Path $key -Name 'DshWinNotifyDataDir' -Value ${psQuote(data)} -PropertyType String -Force | Out-Null`,
		`New-ItemProperty -Path $key -Name 'TargetExecutable' -Value ${psQuote(target)} -PropertyType String -Force | Out-Null`,
		icon.length > 0
			? `$iconKey = Join-Path $key 'DefaultIcon'; if (-not (Test-Path $iconKey)) { New-Item -Path $iconKey -Force | Out-Null }; Set-ItemProperty -Path $iconKey -Name '(default)' -Value ${psQuote(icon)}`
			: '$null',
		`$cmdKey = Join-Path $key 'shell\\open\\command'`,
		'if (-not (Test-Path $cmdKey)) { New-Item -Path $cmdKey -Force | Out-Null }',
		`Set-ItemProperty -Path $cmdKey -Name '(default)' -Value ${psQuote(`wscript.exe //nologo "${launcher}" "%1"`)}`,
		"Write-Output 'ok'"
	].join('; ');
	return runPowerShellAsync(script, () => {
		log('info', 'dsh-task-toast-summary: click-to-focus registered', { protocol, launcher });
	}, (error) => {
		log('warn', 'dsh-task-toast-summary: click-to-focus registration failed', { protocol, error: String((error && error.message) || error) });
	});
}

/** Remove the protocol registration; AppUserModelID is intentionally kept. */
export function removeClickToFocus(protocol, log = () => {}) {
	if (process.platform !== 'win32') return;
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$key = 'HKCU:\\Software\\Classes\\' + ${psQuote(protocol)}`,
		'if (Test-Path $key) { Remove-Item -Path $key -Recurse -Force }',
		"Write-Output 'ok'"
	].join('; ');
	try {
		execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
			stdio: 'ignore',
			windowsHide: true,
			timeout: 15000
		});
		log('info', 'dsh-task-toast-summary: click-to-focus registration removed', { protocol });
	} catch (error) {
		log('warn', 'dsh-task-toast-summary: could not remove click-to-focus registration', { protocol, error: String(error) });
	}
}

function pruneSpool(dir, log = () => {}) {
	try {
		const now = Date.now();
		const entries = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			if (!/^(?:payload-).*\.(?:xml|json|result\.txt)$/.test(entry.name)) continue;
			const full = join(dir, entry.name);
			let info;
			try { info = statSync(full); } catch { continue; }
			if (now - info.mtimeMs > SPOOL_MAX_AGE_MS) {
				try { unlinkSync(full); } catch { /* already gone */ }
				continue;
			}
			entries.push({ full, mtimeMs: info.mtimeMs });
		}
		if (entries.length > SPOOL_MAX_FILES) {
			entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
			for (const entry of entries.slice(SPOOL_MAX_FILES)) {
				try { unlinkSync(entry.full); } catch { /* already gone */ }
			}
		}
	} catch (error) {
		log('warn', 'notify: spool prune failed', String(error));
	}
}

/** Escape text for an XML text node; drop characters XML 1.0 forbids. */
export function xmlText(value) {
	return String(value === undefined || value === null ? '' : value)
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

export function toastMarkup(title, body, focusOnClick = true, launch = PROTOCOL_LAUNCH, options = {}) {
	const opts = options !== null && typeof options === 'object' ? options : {};
	const duration = opts.duration === 'short' || opts.duration === 'long' ? ` duration="${opts.duration}"` : '';
	const attributes = focusOnClick ? ` activationType="protocol" launch="${xmlText(launch)}"` : '';
	let audio = '';
	if (opts.sound === 'silent') audio = '<audio silent="true"/>';
	else if (typeof opts.sound === 'string' && Object.prototype.hasOwnProperty.call(TOAST_SOUNDS, opts.sound)) {
		audio = `<audio src="${TOAST_SOUNDS[opts.sound]}" loop="false"/>`;
	}
	return `<toast${duration}${attributes}><visual><binding template="ToastText02">`
		+ `<text id="1">${xmlText(title)}</text>`
		+ `<text id="2">${xmlText(body)}</text>`
		+ `</binding></visual>${audio}</toast>`;
}

/** Create the toast sink. Ordinary toasts use a short-lived PowerShell process; attention toasts keep one alive until dismissed. */
export function createNotifier(config, deps = {}) {
	const ready = deps.ready;
	const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : spawn;
	const log = typeof deps.logger === 'function' ? deps.logger : () => {};
	const script = typeof deps.scriptPath === 'string' ? deps.scriptPath : scriptPath();
	const dismissScript = typeof deps.dismissScriptPath === 'string' ? deps.dismissScriptPath : join(dirname(script), 'dismiss.ps1');
	const overlayScript = typeof deps.overlayScriptPath === 'string' ? deps.overlayScriptPath : join(dirname(script), 'overlay.ps1');
	const foregroundScript = typeof deps.foregroundScriptPath === 'string' ? deps.foregroundScriptPath : join(dirname(script), 'foreground-state.ps1');
	const shell = typeof deps.powershell === 'string' ? deps.powershell : powershellPath(deps.powershellOverride);
	const display = config.fullscreenOverlay
		? (deps.display ?? createForegroundMonitor({ shell, script: foregroundScript, spawnImpl, log }))
		: null;
	const payloadDir = typeof deps.payloadDir === 'string' ? deps.payloadDir : join(dataDir(), 'spool');
	let spoolReady = false;
	try {
		mkdirSync(payloadDir, { recursive: true });
		spoolReady = true;
	} catch (error) {
		log('error', 'notify: cannot create the payload spool directory', String(error));
	}
	let seq = 0;
	const inflight = new Set();
	const timers = new Map();
	const pending = [];
	/** Notifications that arrived while an exclusive full-screen game owns the display. */
	const deferred = [];
	/** Attention toasts we may need to dismiss later, indexed by their Windows toast tag. */
	const tracked = new Map();
	/** PowerShell processes that keep one dismissible toast alive until its request settles. */
	const heldChildren = new Set();
	/** Short fallback processes that remove an old toast from notification history. */
	const dismissing = new Set();
	let disposed = false;
	let unsubscribeDisplay = () => {};

	/** Only tags minted from our own one-shot attention tokens are eligible for auto-dismissal. */
	function registerTracked(input) {
		if (input === null || typeof input !== 'object' || input.dismissible !== true) return undefined;
		if (typeof input.tag !== 'string' || !/^dsh[0-9a-f]{12}$/.test(input.tag)) return undefined;
		let info = tracked.get(input.tag);
		if (info !== undefined) return info;
		info = {
			tag: input.tag,
			state: 'waiting',
			child: undefined,
			signalPath: undefined,
			dismissRequested: false,
			fallback: false
		};
		tracked.set(input.tag, info);
		return info;
	}

	function displayMode() {
		return display && typeof display.state === 'string' ? display.state : 'normal';
	}

	function queueDeferred(input, info) {
		if (deferred.length >= MAX_PENDING) {
			log('warn', 'notify: deferred queue is full, dropped one', { pending: deferred.length });
			if (info !== undefined) {
				info.state = 'failed';
				tracked.delete(info.tag);
			}
			return;
		}
		if (info !== undefined) {
			if (info.dismissRequested) {
				info.state = 'skipped';
				tracked.delete(info.tag);
				return;
			}
			info.state = 'deferred';
		}
		deferred.push({ input, info });
	}

	function route(input, info) {
		if (disposed || !config.enabled) return;
		const mode = displayMode();
		if (mode === 'exclusive') {
			queueDeferred(input, info);
			return;
		}
		const target = mode === 'fullscreen' ? 'overlay' : 'toast';
		if (info !== undefined) {
			if (info.dismissRequested) {
				info.state = 'skipped';
				tracked.delete(info.tag);
				return;
			}
			info.state = 'starting';
			dispatch(input, info, target);
			return;
		}
		if (inflight.size >= config.maxConcurrent) {
			if (pending.length >= MAX_PENDING) {
				log('warn', 'notify: pending queue is full, dropped one', { pending: pending.length });
				return;
			}
			pending.push(input);
			return;
		}
		dispatch(input, undefined, target);
	}

	function notify(input) {
		if (disposed || !config.enabled) return;
		if (!spoolReady) {
			log('error', 'notify: payload directory unavailable', { payloadDir });
			return;
		}
		const info = registerTracked(input);
		if (info !== undefined) {
			if (info.state !== 'waiting') return;
			route(input, info);
			return;
		}
		route(input);
	}

	function notifyWhenReady(input) {
		if (disposed) return Promise.resolve(false);
		registerTracked(input);
		const waits = [];
		if (typeof ready === 'function') waits.push(Promise.resolve().then(() => ready()).catch(() => undefined));
		if (display && display.ready) waits.push(Promise.resolve(display.ready).catch(() => undefined));
		if (waits.length === 0) {
			notify(input);
			return Promise.resolve(true);
		}
		return Promise.all(waits)
			.then(() => {
				if (disposed) return false;
				notify(input);
				return true;
			});
	}

	let draining = false;
	function drain() {
		if (draining || disposed) return;
		draining = true;
		try {
			while (inflight.size < config.maxConcurrent && pending.length > 0) route(pending.shift());
		} finally {
			draining = false;
		}
	}

	function flushDeferred() {
		if (disposed || deferred.length === 0 || displayMode() === 'exclusive') return;
		const items = deferred.splice(0);
		for (const item of items) {
			if (item.info !== undefined) {
				if (item.info.dismissRequested) {
					item.info.state = 'skipped';
					tracked.delete(item.info.tag);
					continue;
				}
				if (item.info.state !== 'deferred') continue;
				item.info.state = 'waiting';
				route(item.input, item.info);
			} else {
				route(item.input);
			}
		}
	}

	/** An overlay is informational only; a still-pending human request deserves a clickable toast after the game. */
	function remindAttentionAfterOverlay() {
		if (disposed || displayMode() !== 'normal') return;
		for (const info of [...tracked.values()]) {
			if (info.state !== 'exited' || info.mode !== 'overlay'
				|| !info.needsDesktopReminder || info.dismissRequested) continue;
			info.needsDesktopReminder = false;
			info.mode = 'toast';
			info.state = 'waiting';
			route(info.input, info);
		}
	}

	function watchTracked(child, info) {
		info.child = child;
		info.state = 'held';
		heldChildren.add(child);
		let settled = false;
		const finish = (level, message, extra) => {
			if (settled) return;
			settled = true;
			heldChildren.delete(child);
			if (info.child === child) info.child = undefined;
			if (disposed || info.state === 'removing') return;
			if (info.dismissRequested) {
				if (level === 'debug') {
					info.state = 'dismissed';
					tracked.delete(info.tag);
					log('debug', 'notify: attention toast dismissed', extra === undefined ? info.tag : extra);
				} else {
					log('warn', message, extra === undefined ? info.tag : extra);
					runHistoryDismiss(info);
				}
				return;
			}
			if (level === 'debug') {
				info.state = 'exited';
				if (info.mode === 'overlay' && info.needsDesktopReminder) queueMicrotask(remindAttentionAfterOverlay);
				return;
			}
			info.state = 'exited';
			log('warn', message, extra === undefined ? info.tag : extra);
			if (info.mode === 'overlay' && info.needsDesktopReminder) queueMicrotask(remindAttentionAfterOverlay);
		};
		child.on('error', (error) => {
			finish('warn', 'notify: attention helper failed', { tag: info.tag, error: error && error.code ? error.code : String(error) });
		});
		child.on('exit', (code, signal) => {
			if (code === 0) finish('debug', 'notify: attention helper exited');
			else finish('warn', 'notify: attention helper exited before it could dismiss', { tag: info.tag, code, signal });
		});
	}

	function runHistoryDismiss(info) {
		if (disposed || info.fallback) return;
		info.fallback = true;
		info.state = 'removing';
		const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', dismissScript, '-Tag', info.tag, '-Group', ATTENTION_TOAST_GROUP, '-AppId', config.appId];
		let child;
		try {
			child = spawnImpl(shell, args, { stdio: 'ignore', windowsHide: true });
		} catch (error) {
			log('warn', 'notify: failed to start history dismissal', String(error));
			tracked.delete(info.tag);
			return;
		}
		dismissing.add(child);
		let settled = false;
		const finish = (level, message) => {
			if (settled) return;
			settled = true;
			dismissing.delete(child);
			clearTimeout(timer);
			timers.delete(child);
			if (!disposed) log(level, message, info.tag);
			if (level !== 'warn') info.state = 'dismissed';
			tracked.delete(info.tag);
		};
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* already gone */ }
			finish('warn', 'notify: history dismissal did not finish in time');
		}, config.timeoutMs);
		timers.set(child, timer);
		if (typeof timer.unref === 'function') timer.unref();
		child.on('error', (error) => finish('warn', 'notify: history dismissal failed: ' + (error && error.code ? error.code : String(error))));
		child.on('exit', (code) => finish(code === 0 ? 'debug' : 'warn', code === 0 ? 'notify: attention toast removed from history' : 'notify: history dismissal exited with code ' + String(code)));
	}

	function dismissAttention(tag) {
		if (disposed || typeof tag !== 'string') return false;
		const info = tracked.get(tag);
		if (info === undefined) return false;
		if (info.dismissRequested) return true;
		info.dismissRequested = true;
		if (info.state === 'waiting' || info.state === 'starting' || info.state === 'deferred') return true;
		if (info.state === 'exited' && info.needsDesktopReminder) {
			info.needsDesktopReminder = false;
			info.state = 'dismissed';
			tracked.delete(info.tag);
			return true;
		}
		if (info.state === 'held' && info.signalPath !== undefined) {
			try {
				writeFileSync(info.signalPath, 'dismiss\n', { encoding: 'utf8', flag: 'wx' });
				return true;
			} catch (error) {
				if (error && error.code === 'EEXIST') return true;
				log('warn', 'notify: could not signal attention helper', String(error));
			}
		}
		if (info.state === 'held') {
			try { info.child.kill(); } catch { /* helper already gone */ }
		}
		runHistoryDismiss(info);
		return true;
	}

	function dispatch(input, info, mode = 'toast') {
		if (disposed) return;
		pruneSpool(payloadDir, log);
		const overlayMode = mode === 'overlay';
		let markupPath;
		let resultPath;
		let signalPath;
		try {
			seq += 1;
			const stamp = 'payload-' + process.pid + '-' + Date.now() + '-' + seq;
			markupPath = join(payloadDir, stamp + (overlayMode ? '.overlay.json' : '.xml'));
			resultPath = join(payloadDir, stamp + '.result.txt');
			if (info !== undefined) signalPath = join(payloadDir, stamp + '.dismiss.txt');
			if (overlayMode) {
				writeFileSync(markupPath, JSON.stringify({
					title: input.title,
					body: input.body,
					durationMs: config.fullscreenOverlayMs,
					corner: config.fullscreenOverlayCorner,
					kind: typeof input.kind === 'string' ? input.kind : 'notice'
				}), { encoding: 'utf8' });
			} else {
				const launch = typeof input.launch === 'string' && input.launch.length > 0 ? input.launch : PROTOCOL_LAUNCH;
				const style = { duration: input.duration, sound: input.sound };
				writeFileSync(markupPath, toastMarkup(input.title, input.body, config.focusOnClick, launch, style), { encoding: 'utf8' });
				writeFileSync(join(payloadDir, stamp + '.json'), JSON.stringify({
					title: input.title,
					body: input.body,
					launch,
					...(input.duration === undefined ? {} : { duration: input.duration }),
					...(input.sound === undefined ? {} : { sound: input.sound }),
					...(info === undefined ? {} : { tag: info.tag, group: ATTENTION_TOAST_GROUP })
				}), { encoding: 'utf8' });
			}
		} catch (error) {
			log('error', 'notify: failed to write the toast markup', String(error));
			if (info !== undefined) { info.state = 'failed'; tracked.delete(info.tag); }
			queueMicrotask(drain);
			return;
		}
		const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', overlayMode ? overlayScript : script];
		if (overlayMode) {
			args.push('-InputFile', markupPath, '-Result', resultPath);
			if (info !== undefined) {
				info.signalPath = signalPath;
				args.push('-SignalFile', signalPath, '-OwnerPid', String(process.pid));
			}
		} else {
			args.push('-Markup', markupPath, '-AppId', config.appId, '-Result', resultPath);
			if (info !== undefined) {
				info.signalPath = signalPath;
				args.push('-Tag', info.tag, '-Group', ATTENTION_TOAST_GROUP, '-DismissFile', signalPath, '-OwnerPid', String(process.pid));
			}
		}
		if (info !== undefined) {
			info.mode = mode;
			info.input = input;
			if (overlayMode) info.needsDesktopReminder = true;
		}
		let child;
		try {
			child = spawnImpl(shell, args, { stdio: 'ignore', windowsHide: true });
		} catch (error) {
			log('error', 'notify: failed to start PowerShell', String(error));
			if (info !== undefined) { info.state = 'failed'; tracked.delete(info.tag); }
			queueMicrotask(drain);
			return;
		}
		if (info !== undefined) {
			watchTracked(child, info);
			return;
		}
		inflight.add(child);
		let settled = false;
		const finish = (level, message, extra) => {
			if (settled) return;
			settled = true;
			inflight.delete(child);
			timers.delete(child);
			clearTimeout(timer);
			if (!disposed) {
				if (level !== 'debug') log(level, message, extra === undefined ? input.title : extra);
				queueMicrotask(drain);
			}
		};
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* already gone */ }
			finish('warn', 'notify: PowerShell did not finish in time');
		}, overlayMode ? Math.max(config.timeoutMs, config.fullscreenOverlayMs + 4000) : config.timeoutMs);
		timers.set(child, timer);
		if (typeof timer.unref === 'function') timer.unref();
		child.on('error', (error) => {
			clearTimeout(timer);
			finish('error', 'notify: PowerShell failed to start (' + (error && error.code ? error.code : String(error)) + ')');
		});
		child.on('exit', (code, signal) => {
			clearTimeout(timer);
			if (code === 0) {
				finish('debug', overlayMode ? 'notify: overlay dispatched' : 'notify: toast dispatched');
				return;
			}
			finish('warn', 'notify: PowerShell exited with code ' + String(code) + (signal === null || signal === undefined ? '' : ' (' + String(signal) + ')'), { result: resultPath });
		});
	}

	function dispose() {
		if (disposed) return;
		disposed = true;
		pending.length = 0;
		deferred.length = 0;
		unsubscribeDisplay();
		if (display && typeof display.dispose === 'function') display.dispose();
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
		for (const child of inflight) {
			try { child.kill(); } catch { /* already gone */ }
		}
		for (const child of heldChildren) {
			try { child.kill(); } catch { /* already gone */ }
		}
		for (const child of dismissing) {
			try { child.kill(); } catch { /* already gone */ }
		}
		inflight.clear();
		heldChildren.clear();
		dismissing.clear();
		tracked.clear();
	}

	if (display !== null) {
		unsubscribeDisplay = typeof display.onStateChange === 'function'
			? display.onStateChange((state) => {
				if (disposed) return;
				if (state !== 'exclusive') flushDeferred();
				if (state === 'normal') remindAttentionAfterOverlay();
			})
			: () => {};
		if (typeof display.start === 'function') {
			try { display.start(); } catch (error) { log('warn', 'foreground monitor failed to start', String(error)); }
		}
	}

	return { notify, notifyWhenReady, dismissAttention, dispose, inflight, heldChildren, pending, deferred, payloadDir, display };
}

/**
 * Mount the notification listeners.
 *
 * @param ctx - Host plugin context.
 * @param config - raw row config; defaults live in DEFAULT_CONFIG.
 * @param deps - test seams; production never passes this.
 */
export function apply(ctx, config, deps = {}) {
	const resolved = normalizeConfig(config);
	const log = makeLogger(resolved.log);
	log('info', 'dsh-task-toast-summary: activating', {
		script: scriptPath(),
		powershell: powershellPath(),
		config: { ...resolved }
	});
	if (!resolved.enabled) {
		log('info', 'dsh-task-toast-summary: disabled by config');
		return;
	}

	let brandReady = Promise.resolve();
	const notifier = typeof deps.notifier !== 'undefined'
		? deps.notifier
		: createNotifier(resolved, { logger: log, ready: () => brandReady });
	let active = true;
	function send(input) {
		if (!active) return;
		try {
			const result = notifier.notifyWhenReady(input);
			if (result !== null && result !== undefined && typeof result.catch === 'function') {
				result.catch((error) => log('warn', 'dsh-task-toast-summary: notification failed', String(error)));
			}
		} catch (error) {
			log('warn', 'dsh-task-toast-summary: notification failed', String(error));
		}
	}
	ctx.effect(() => () => {
		active = false;
		if (notifier !== null && notifier !== undefined && typeof notifier.dispose === 'function') notifier.dispose();
	}, 'dsh-task-toast-summary: notification runtime');
	const pluginDataDir = dataDir();
	const attention = deps.attentionTracker ?? createAttentionTracker({
		graceMs: resolved.attentionGraceMs,
		tokenDir: join(pluginDataDir, 'navigation-tokens'),
		onWarning: (message, error) => log('warn', message, error)
	});
	ctx.effect(() => () => {
		if (attention !== null && attention !== undefined && typeof attention.dispose === 'function') attention.dispose();
	}, 'dsh-task-toast-summary: attention requests');
	const clickFile = join(pluginDataDir, ATTENTION_CLICK_FILE);
	const clickDir = join(pluginDataDir, ATTENTION_CLICK_DIR);

	const registerBrand = typeof deps.registerBrand === 'function' ? deps.registerBrand : scheduleBrand;
	const registerClick = typeof deps.registerClick === 'function' ? deps.registerClick : scheduleClickToFocus;
	const clickLibDir = join(dataDir(), 'lib');
	if (resolved.focusOnClick) {
		registerClick(join(packageRoot(), 'lib'), clickLibDir, ACTIVATION_PROTOCOL, log, process.execPath);
	}
	if (resolved.registerAppId && resolved.appId !== POWERSHELL_APP_ID) {
		brandReady = Promise.resolve(registerBrand(resolved.appId, resolved.icon, resolved.title, clickLibDir, log));
	}
	if (resolved.focusOnClick && typeof ctx.inject === 'function') {
		try {
			const handoff = createNavigationHandoff({ tracker: attention, clickFile, clickDir, log });
			ctx.inject(['webServer'], (scope) => {
				scope.effect(() => scope.webServer.register({
					kind: 'exact',
					path: ATTENTION_CLICK_PATH,
					// DSH Desktop reaches same-origin routes through Electron IPC;
					// anonymous routes still pass WebServer's origin check.
					auth: 'anonymous',
					handler: createAttentionClickHandler({
						handoff,
						log
					})
				}), 'dsh-task-toast-summary: attention click endpoint');
				scope.effect(() => scope.webServer.register({
					kind: 'exact',
					path: ATTENTION_CLICK_ACK_PATH,
					auth: 'anonymous',
					handler: createAttentionClickAckHandler({ handoff })
				}), 'dsh-task-toast-summary: attention click acknowledgement endpoint');
			});
		} catch (error) {
			log('warn', 'dsh-task-toast-summary: attention navigation unavailable', String(error));
		}
	}

	/** Bypass the agent-scope filter, while Cordis keeps ownership on this plugin ctx. */
	const OBSERVE = { global: true };
	/** Run before the Remote UI forwarder can take ownership of a waterfall. */
	const OBSERVE_REQUEST = { global: true, prepend: true };
	const states = new Map();

	function stateOf(sessionId) {
		let state = states.get(sessionId);
		if (state === undefined) {
			state = {
				lastAssistantText: '',
				askedInTurn: false
			};
			states.set(sessionId, state);
		}
		return state;
	}

	function onTurnEnd(session, event) {
		if (!resolved.notifyOnTurnEnd) return;
		const state = stateOf(session.id);
		const asked = state.askedInTurn;
		state.askedInTurn = false;
		if (resolved.suppressTurnEndAfterAsk && asked) return;
		log('info', 'dsh-task-toast-summary: turn finished', {
			session: session.id,
			answerChars: state.lastAssistantText.length
		});
		const sessionId = typeof session.id === 'string' ? session.id : '';
		const token = resolved.focusOnClick && sessionId && typeof attention.issueNavigation === 'function'
			? attention.issueNavigation(sessionId, 'completion')
			: null;
		send({
			title: resolved.title,
			body: completionBody(state.lastAssistantText, resolved.summaryChars),
			kind: 'completion',
			launch: token ? `${PROTOCOL_ATTENTION}${token}` : PROTOCOL_LAUNCH,
			duration: resolved.completionDuration,
			sound: resolved.completionSound
		});
	}

	function sessionIdOf(agent) {
		if (agent === null || agent === undefined || typeof agent !== 'object') return '';
		if (agent.session !== null && typeof agent.session === 'object' && typeof agent.session.id === 'string') return agent.session.id;
		return typeof agent.id === 'string' ? agent.id : '';
	}

	function announceAttention(kind, request, agent, token) {
		const sessionId = sessionIdOf(agent);
		const body = kind === 'approval'
			? approvalBody(request, resolved.detailChars)
			: questionBody(request, resolved.detailChars);
		const tag = resolved.dismissResolvedAttention && typeof notifier.dismissAttention === 'function'
			? toastTagForAttention(token)
			: undefined;
		send({
			title: resolved.title,
			body,
			kind,
			launch: sessionId ? `${PROTOCOL_ATTENTION}${token}` : PROTOCOL_LAUNCH,
			duration: resolved.attentionDuration,
			sound: resolved.attentionSound,
			...(tag === undefined ? {} : { tag, dismissible: true })
		});
		if (agent !== undefined && agent !== null && typeof agent.id === 'string') stateOf(agent.id).askedInTurn = true;
		log('info', 'dsh-task-toast-summary: attention still pending', {
			kind,
			session: sessionId,
			...(kind === 'approval' && typeof request.toolName === 'string' ? { tool: request.toolName } : {})
		});
		return tag === undefined ? undefined : { tag, dismiss: () => notifier.dismissAttention(tag) };
	}

	function observeAttention(kind, request, outcome) {
		if (request === null || request === undefined || typeof request !== 'object') return;
		const agent = request.agent;
		if (agent !== undefined && agent !== null && isSubagentSession(agent.session)) return;
		const enabled = kind === 'approval' ? resolved.notifyOnApproval : resolved.notifyOnQuestion;
		attention.watch(request, {
			enabled,
			kind,
			sessionId: sessionIdOf(agent),
			onAttention: (token) => announceAttention(kind, request, agent, token),
			onResolved: (handle) => {
				if (handle === undefined || handle === null || typeof handle.dismiss !== 'function') return;
				try {
					const requested = handle.dismiss();
					if (requested !== false) {
						log('debug', 'dsh-task-toast-summary: resolved attention dismissal requested', { kind, tag: handle.tag });
					}
				} catch (error) {
					log('warn', 'dsh-task-toast-summary: resolved attention dismissal failed', String(error));
				}
			}
		}, outcome);
	}

	ctx.on('session/event', (session, event) => {
		try {
			if (session === null || session === undefined || event === null || event === undefined) return;
			if (resolved.probe) log('info', 'probe: session/event', { type: event.type });
			if (isSubagentSession(session)) return;
			if (event.type === 'turn/start') {
				const state = stateOf(session.id);
				state.askedInTurn = false;
				state.lastAssistantText = '';
				return;
			}
			if (event.type === 'assistant/message') {
				const data = event.data;
				const text = textOfMessage(data === undefined ? undefined : data.message);
				stateOf(session.id).lastAssistantText = text;
				return;
			}
			if (event.type === 'turn/end') {
				const reason = event.data === undefined ? undefined : event.data.reason;
				const kind = reason === undefined || reason === null ? 'unknown' : String(reason.kind);
				if (kind === 'completed') onTurnEnd(session, event);
			}
		} catch (error) {
			log('error', 'dsh-task-toast-summary: session/event listener failed', String(error));
		}
	}, OBSERVE);

	ctx.on('user-questions/request', (request, next) => {
		const outcome = next();
		try {
			observeAttention('question', request, outcome);
		} catch (error) {
			log('error', 'dsh-task-toast-summary: question listener failed', String(error));
		}
		return outcome;
	}, OBSERVE_REQUEST);

	ctx.on('approval/request', (request, next) => {
		const outcome = next();
		try {
			observeAttention('approval', request, outcome);
		} catch (error) {
			log('error', 'dsh-task-toast-summary: approval listener failed', String(error));
		}
		return outcome;
	}, OBSERVE_REQUEST);

	ctx.on('session/disposed', (session) => {
		if (session !== null && session !== undefined) states.delete(session.id);
	}, OBSERVE);

	log('info', 'dsh-task-toast-summary: listeners registered', { global: true });
	return { normalizeConfig: resolved, notifier, states, attention, clickFile };
}

export { DEFAULT_CONFIG, POWERSHELL_APP_ID };
