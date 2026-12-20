/**
 * Send one real toast through the plugin's own chain.
 *
 *   node tools/send-test-toast.mjs "测试一下"
 *   node tools/send-test-toast.mjs "待处理提醒" --duration long --sound reminder
 *
 * --duration: short | long
 * --sound: default | im | mail | reminder | sms | silent
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	createNotifier,
	normalizeConfig,
	packageRoot,
	scheduleBrand,
	scheduleClickToFocus
} from '../lib/index.js';

const args = process.argv.slice(2);
let sound = '';
let duration = '';
const words = [];
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--sound' && i + 1 < args.length) { sound = args[i + 1]; i += 1; continue; }
	if (args[i] === '--duration' && i + 1 < args.length) { duration = args[i + 1]; i += 1; continue; }
	words.push(args[i]);
}
const body = words.join(' ').trim() || '这是一条测试通知';
const config = normalizeConfig({
	...(sound ? { completionSound: sound } : {}),
	...(duration ? { completionDuration: duration } : {})
});
const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0
	? process.env.DSH_HOME.trim()
	: join(homedir(), '.dsh');
const targetDir = join(home, 'dsh-task-toast-summary', 'lib');

// Run from Node CLI, process.execPath is node.exe rather than the desktop
// application. Only update the protocol when DSH's executable is known; an
// ordinary terminal must not overwrite a working click target with Node.
const targetExecutable = [process.env.DSH_TASK_TOAST_SUMMARY_TARGET, process.env.DSH_NODE_EXECUTABLE]
	.map((value) => typeof value === 'string' ? value.trim() : '')
	.find((value) => value.length > 0) ?? '';

if (config.focusOnClick && targetExecutable.length > 0) {
	await scheduleClickToFocus(join(packageRoot(), 'lib'), targetDir, 'dsh-task-toast-summary', () => {}, targetExecutable);
} else if (config.focusOnClick) {
	console.log('Click target not changed. Set DSH_TASK_TOAST_SUMMARY_TARGET to the DSH executable to re-register click-to-focus.');
}
if (config.registerAppId) {
	await scheduleBrand(config.appId, config.icon, config.title, targetDir, () => {});
}

const notifier = createNotifier(config, {});
notifier.notify({
	title: config.title,
	body: `测试通知：${body}`,
	duration: config.completionDuration,
	sound: config.completionSound
});
console.log(`toast dispatched (${config.completionDuration}, ${config.completionSound}); check the bottom-right corner of Windows.`);
setTimeout(() => process.exit(0), 2000);
