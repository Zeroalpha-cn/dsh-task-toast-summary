/**
 * Lightweight, read-only foreground monitor used only while fullscreen overlays are enabled.
 * It never touches the foreground process; the PowerShell helper reads window geometry
 * and Windows' notification state at a slow interval.
 */
import { spawn } from 'node:child_process';

export const DISPLAY_STATES = new Set(['normal', 'fullscreen', 'exclusive']);

export function createForegroundMonitor(options = {}) {
	const shell = options.shell;
	const script = options.script;
	const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
	const intervalMs = Number.isFinite(options.intervalMs) ? Math.max(250, Math.floor(options.intervalMs)) : 700;
	const startupTimeoutMs = Number.isFinite(options.startupTimeoutMs) ? Math.max(100, options.startupTimeoutMs) : 1500;
	const log = typeof options.log === 'function' ? options.log : () => {};
	let state = 'normal';
	let ready = false;
	let disposed = false;
	let child;
	let resolveReady;
	const readyPromise = new Promise((resolve) => { resolveReady = resolve; });
	const listeners = new Set();
	const timer = setTimeout(markReady, startupTimeoutMs);
	if (typeof timer.unref === 'function') timer.unref();

	function markReady() {
		if (ready) return;
		ready = true;
		clearTimeout(timer);
		resolveReady();
	}

	function publish(next) {
		if (!DISPLAY_STATES.has(next) || next === state) return;
		state = next;
		for (const listener of listeners) {
			try { listener(state); } catch (error) { log('warn', 'display-state listener failed', String(error)); }
		}
	}

	function start() {
		if (disposed || child || process.platform !== 'win32' || !shell || !script) {
			markReady();
			return;
		}
		let spawned;
		try {
			spawned = spawnImpl(shell, [
				'-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
				'-File', script, '-IntervalMs', String(intervalMs),
			], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
		} catch (error) {
			log('warn', 'foreground monitor failed to start', String(error));
			markReady();
			return;
		}
		child = spawned;
		if (spawned.stdout && typeof spawned.stdout.setEncoding === 'function') spawned.stdout.setEncoding('utf8');
		let buffer = '';
		if (spawned.stdout && typeof spawned.stdout.on === 'function') {
			spawned.stdout.on('data', (chunk) => {
				if (disposed || child !== spawned) return;
				buffer += String(chunk);
				let at;
				while ((at = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, at).trim();
					buffer = buffer.slice(at + 1);
					if (!DISPLAY_STATES.has(line)) continue;
					markReady();
					publish(line);
				}
			});
		}
		if (typeof spawned.on === 'function') {
			spawned.on('error', (error) => {
				if (child !== spawned) return;
				log('warn', 'foreground monitor failed', String(error));
				markReady();
				if (!disposed) publish('normal');
			});
			spawned.on('exit', (code, signal) => {
				if (child !== spawned) return;
				child = undefined;
				markReady();
				if (!disposed) {
					log('warn', 'foreground monitor exited', { code, signal });
					publish('normal');
				}
			});
		}
	}

	function dispose() {
		if (disposed) return;
		disposed = true;
		clearTimeout(timer);
		const current = child;
		child = undefined;
		if (current && typeof current.kill === 'function') {
			try { current.kill(); } catch { /* already gone */ }
		}
		listeners.clear();
		markReady();
	}

	function onStateChange(listener) {
		if (typeof listener !== 'function') return () => {};
		listeners.add(listener);
		return () => listeners.delete(listener);
	}

	return {
		start,
		dispose,
		onStateChange,
		get state() { return state; },
		get ready() { return readyPromise; },
	};
}
