import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

const requireFromHere = createRequire(import.meta.url);

function resolveShutdownIpcHookPath(): string {
	return resolve(process.cwd(), "test/integration/shutdown-ipc-hook.cjs");
}

function resolveTsxLoaderImportSpecifier(): string {
	return pathToFileURL(requireFromHere.resolve("tsx")).href;
}

function initGitRepository(path: string): void {
	const init = spawnSync("git", ["init"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (init.status !== 0) {
		throw new Error(`Failed to initialize git repository at ${path}`);
	}
	const checkout = spawnSync("git", ["checkout", "-B", "main"], {
		cwd: path,
		stdio: "ignore",
		env: createGitTestEnv(),
	});
	if (checkout.status !== 0) {
		throw new Error(`Failed to create main branch at ${path}`);
	}
}

function runGit(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: createGitTestEnv(),
	});
	if (result.status !== 0) {
		throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
	}
	return result.stdout.trim();
}

function commitAll(cwd: string, message: string): string {
	runGit(cwd, ["add", "."]);
	runGit(cwd, ["commit", "-qm", message]);
	return runGit(cwd, ["rev-parse", "HEAD"]);
}

async function getAvailablePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			resolveListen();
		});
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : null;
	await new Promise<void>((resolveClose, rejectClose) => {
		server.close((error) => {
			if (error) {
				rejectClose(error);
				return;
			}
			resolveClose();
		});
	});
	if (!port) {
		throw new Error("Could not allocate a test port.");
	}
	return port;
}

async function waitForServerStart(process: ChildProcess, timeoutMs = 10_000): Promise<void> {
	await new Promise<void>((resolveStart, rejectStart) => {
		if (!process.stdout || !process.stderr) {
			rejectStart(new Error("Expected child process stdout/stderr pipes to be available."));
			return;
		}
		let settled = false;
		let stdout = "";
		let stderr = "";
		const timeoutId = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			rejectStart(new Error(`Timed out waiting for server start.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, timeoutMs);
		const handleOutput = (chunk: Buffer, source: "stdout" | "stderr") => {
			const text = chunk.toString();
			if (source === "stdout") {
				stdout += text;
			} else {
				stderr += text;
			}
			if (!stdout.includes("Cline Kanban running at ") || settled) {
				return;
			}
			settled = true;
			clearTimeout(timeoutId);
			resolveStart();
		};
		process.stdout.on("data", (chunk: Buffer) => {
			handleOutput(chunk, "stdout");
		});
		process.stderr.on("data", (chunk: Buffer) => {
			handleOutput(chunk, "stderr");
		});
		process.once("exit", (code, signal) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeoutId);
			rejectStart(
				new Error(
					`Server process exited before startup (code=${String(code)} signal=${String(signal)}).\nstdout:\n${stdout}\nstderr:\n${stderr}`,
				),
			);
		});
	});
}

function installBrowserOpenStub(binDir: string, logPath: string): void {
	mkdirSync(binDir, { recursive: true });
	const script = `#!/usr/bin/env sh
printf '%s\n' "$*" >> ${JSON.stringify(logPath)}
`;
	const commandNames = process.platform === "darwin" ? ["open"] : ["xdg-open"];
	for (const commandName of commandNames) {
		const scriptPath = join(binDir, commandName);
		writeFileSync(scriptPath, script, "utf8");
		chmodSync(scriptPath, 0o755);
	}
}

function readBrowserOpenLog(logPath: string): string[] {
	if (!existsSync(logPath)) {
		return [];
	}
	return readFileSync(logPath, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

async function waitForBrowserOpenCount(logPath: string, expectedCount: number, timeoutMs = 2_000): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (readBrowserOpenLog(logPath).length >= expectedCount) {
			return;
		}
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 25);
		});
	}
	throw new Error(
		`Timed out waiting for browser open count ${expectedCount}. Current log: ${readBrowserOpenLog(logPath).join(", ")}`,
	);
}

async function waitForExit(process: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (process.exitCode !== null) {
		return true;
	}

	return await new Promise<boolean>((resolveExit) => {
		const handleExit = () => {
			clearTimeout(timeoutId);
			resolveExit(true);
		};
		const timeoutId = setTimeout(() => {
			process.removeListener("exit", handleExit);
			resolveExit(false);
		}, timeoutMs);
		process.once("exit", handleExit);
	});
}

async function requestGracefulShutdown(process: ChildProcess): Promise<void> {
	if (typeof process.send !== "function" || !process.connected) {
		process.kill("SIGINT");
		return;
	}

	await new Promise<void>((resolveSend) => {
		process.send?.({ type: "kanban.shutdown" }, () => {
			resolveSend();
		});
	});
}

function spawnSourceCli(
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; stdio?: ChildProcess["stdio"] },
) {
	const cliEntrypoint = resolve(process.cwd(), "src/cli.ts");
	return spawn(process.execPath, ["--import", resolveTsxLoaderImportSpecifier(), cliEntrypoint, ...args], {
		cwd: options.cwd,
		env: options.env,
		stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
	});
}

async function runCliCommandAndCollectOutput(options: {
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; didExit: boolean }> {
	const process = spawnSourceCli(options.args, {
		cwd: options.cwd,
		env: options.env,
	});

	let stdout = "";
	let stderr = "";
	process.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	process.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});

	const didExit = await waitForExit(process, options.timeoutMs ?? 8_000);
	if (!didExit) {
		process.kill("SIGKILL");
	}

	return {
		stdout,
		stderr,
		exitCode: process.exitCode,
		didExit,
	};
}

describe("source task commands", () => {
	it("exits after creating a task when the runtime server is already running", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-exit-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-exit-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Exit Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const commandProcess = spawnSourceCli(
					[
						"task",
						"create",
						"--prompt",
						"Add a demo banner component to the homepage that displays a welcome message and current weather summary",
						"--project-path",
						projectPath,
					],
					{
						cwd: projectPath,
						env,
					},
				);

				let stdout = "";
				let stderr = "";
				commandProcess.stdout?.on("data", (chunk: Buffer) => {
					stdout += chunk.toString();
				});
				commandProcess.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});

				const didExit = await waitForExit(commandProcess, 8_000);
				if (!didExit) {
					commandProcess.kill("SIGKILL");
				}

				expect(didExit, `task create did not exit in time.\nstdout:\n${stdout}\nstderr:\n${stderr}`).toBe(true);
				expect(commandProcess.exitCode).toBe(0);
				expect(stdout).toContain('"ok": true');
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("opens only for launch invocations", { timeout: 60_000 }, async () => {
		if (process.platform === "win32") {
			return;
		}

		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-root-launch-open-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-root-launch-open-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Root Launch Browser Open Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const browserStubBinDir = join(homeDir, "browser-bin");
			const browserOpenLogPath = join(homeDir, "browser-open.log");
			installBrowserOpenStub(browserStubBinDir, browserOpenLogPath);
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
				PATH: `${browserStubBinDir}:${process.env.PATH ?? ""}`,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				for (const [args, expectedOpenCount] of [
					[[], 1],
					[["task", "list", "--project-path", projectPath], 1],
					[["--agent", "codex"], 2],
					[["--port", port], 3],
				] as const) {
					const result = await runCliCommandAndCollectOutput({
						args: [...args],
						cwd: projectPath,
						env,
					});
					expect(result.didExit).toBe(true);
					expect(result.exitCode).toBe(0);
					await waitForBrowserOpenCount(browserOpenLogPath, expectedOpenCount);
					expect(readBrowserOpenLog(browserOpenLogPath)).toHaveLength(expectedOpenCount);
				}
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("supports trashing and deleting tasks by column", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-trash-delete-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-trash-delete-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Trash Delete Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				for (const prompt of [
					"Create a temporary task for trash and delete",
					"Create another temporary task for trash and delete",
				]) {
					const created = await runCliCommandAndCollectOutput({
						args: ["task", "create", "--prompt", prompt, "--project-path", projectPath],
						cwd: projectPath,
						env,
					});
					expect(
						created.didExit,
						`task create did not exit in time.\nstdout:\n${created.stdout}\nstderr:\n${created.stderr}`,
					).toBe(true);
					expect(created.exitCode).toBe(0);

					const createdPayload = JSON.parse(created.stdout) as {
						ok?: boolean;
						task?: { id?: string };
					};
					expect(createdPayload.ok).toBe(true);
					expect(typeof createdPayload.task?.id).toBe("string");
				}

				const trashed = await runCliCommandAndCollectOutput({
					args: ["task", "trash", "--column", "backlog", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					trashed.didExit,
					`task trash did not exit in time.\nstdout:\n${trashed.stdout}\nstderr:\n${trashed.stderr}`,
				).toBe(true);
				expect(trashed.exitCode).toBe(0);
				expect(trashed.stdout).toContain('"ok": true');
				expect(trashed.stdout).toContain('"column": "backlog"');
				expect(trashed.stdout).toContain('"count": 2');

				const listedTrashBeforeDelete = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--column", "trash", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					listedTrashBeforeDelete.didExit,
					`task list --column trash did not exit in time.\nstdout:\n${listedTrashBeforeDelete.stdout}\nstderr:\n${listedTrashBeforeDelete.stderr}`,
				).toBe(true);
				expect(listedTrashBeforeDelete.exitCode).toBe(0);
				expect(listedTrashBeforeDelete.stdout).toContain('"count": 2');

				const deletedTrash = await runCliCommandAndCollectOutput({
					args: ["task", "delete", "--column", "trash", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					deletedTrash.didExit,
					`task delete --column trash did not exit in time.\nstdout:\n${deletedTrash.stdout}\nstderr:\n${deletedTrash.stderr}`,
				).toBe(true);
				expect(deletedTrash.exitCode).toBe(0);
				expect(deletedTrash.stdout).toContain('"ok": true');
				expect(deletedTrash.stdout).toContain('"column": "trash"');
				expect(deletedTrash.stdout).toContain('"count": 2');

				const listedTrash = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--column", "trash", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(
					listedTrash.didExit,
					`task list --column trash did not exit in time.\nstdout:\n${listedTrash.stdout}\nstderr:\n${listedTrash.stderr}`,
				).toBe(true);
				expect(listedTrash.exitCode).toBe(0);
				expect(listedTrash.stdout).toContain('"count": 0');
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("treats create-time reasoning inherit as no explicit override", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-cline-reasoning-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-cline-reasoning-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Cline Reasoning Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const inheritedCreate = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Create a task that inherits workspace reasoning",
						"--project-path",
						projectPath,
						"--cline-reasoning-effort",
						"inherit",
					],
					cwd: projectPath,
					env,
				});
				expect(inheritedCreate.didExit).toBe(true);
				expect(inheritedCreate.exitCode).toBe(0);

				const inheritedPayload = JSON.parse(inheritedCreate.stdout) as {
					ok?: boolean;
					task?: { clineSettings?: Record<string, unknown> };
				};
				expect(inheritedPayload.ok).toBe(true);
				expect(inheritedPayload.task?.clineSettings).toBeUndefined();

				const defaultCreate = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Create a task that uses model default reasoning",
						"--project-path",
						projectPath,
						"--cline-reasoning-effort",
						"default",
					],
					cwd: projectPath,
					env,
				});
				expect(defaultCreate.didExit).toBe(true);
				expect(defaultCreate.exitCode).toBe(0);

				const defaultPayload = JSON.parse(defaultCreate.stdout) as {
					ok?: boolean;
					task?: { clineSettings?: Record<string, unknown> };
				};
				expect(defaultPayload.ok).toBe(true);
				expect(defaultPayload.task?.clineSettings).toEqual({});
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists --model on task create, update, and clear", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-model-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-model-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Task Model Test\n", "utf8");
			commitAll(projectPath, "init");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				const created = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Persisted model test",
						"--project-path",
						projectPath,
						"--agent-id",
						"codex",
						"--model",
						"gpt-5.4",
						"--title",
						"test",
					],
					cwd: projectPath,
					env,
				});
				expect(created.didExit).toBe(true);
				expect(created.exitCode).toBe(0);
				const createdPayload = JSON.parse(created.stdout) as {
					ok?: boolean;
					task?: { id?: string; model?: string; agentId?: string };
				};
				expect(createdPayload.ok).toBe(true);
				expect(createdPayload.task?.agentId).toBe("codex");
				expect(createdPayload.task?.model).toBe("gpt-5.4");
				const taskId = createdPayload.task?.id ?? "";
				expect(taskId.length).toBeGreaterThan(0);

				const listed = await runCliCommandAndCollectOutput({
					args: ["task", "list", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(listed.exitCode).toBe(0);
				const listedPayload = JSON.parse(listed.stdout) as {
					tasks?: Array<{ id: string; model?: string }>;
				};
				const persisted = listedPayload.tasks?.find((t) => t.id === taskId);
				expect(persisted?.model).toBe("gpt-5.4");

				const updated = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"update",
						"--task-id",
						taskId,
						"--project-path",
						projectPath,
						"--model",
						"claude-sonnet-4-6",
					],
					cwd: projectPath,
					env,
				});
				expect(updated.exitCode).toBe(0);
				const updatedPayload = JSON.parse(updated.stdout) as {
					ok?: boolean;
					task?: { model?: string };
				};
				expect(updatedPayload.ok).toBe(true);
				expect(updatedPayload.task?.model).toBe("claude-sonnet-4-6");

				const cleared = await runCliCommandAndCollectOutput({
					args: ["task", "update", "--task-id", taskId, "--project-path", projectPath, "--model", "default"],
					cwd: projectPath,
					env,
				});
				expect(cleared.exitCode).toBe(0);
				const clearedPayload = JSON.parse(cleared.stdout) as {
					ok?: boolean;
					task?: { model?: string };
				};
				expect(clearedPayload.ok).toBe(true);
				expect(clearedPayload.task?.model).toBeUndefined();
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("rejects --model on the Cline agent (collision matrix 19a-c)", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-model-cline-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-model-cline-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Cline Model Collision Test\n", "utf8");
			commitAll(projectPath, "init");

			// Pre-write the global runtime config so selectedAgentId === cline before the server starts.
			// Without this, kanban auto-detects the best installed agent (typically a non-Cline CLI on the test
			// machine), which would skip the case-19c rejection and let the update succeed.
			const globalConfigDir = join(homeDir, ".cline", "kanban");
			mkdirSync(globalConfigDir, { recursive: true });
			writeFileSync(join(globalConfigDir, "config.json"), JSON.stringify({ selectedAgentId: "cline" }), "utf8");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				// 19a: explicit --agent-id cline + --model on create → reject (explicit form)
				const create19a = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Test 19a",
						"--project-path",
						projectPath,
						"--agent-id",
						"cline",
						"--model",
						"gpt-5.4",
					],
					cwd: projectPath,
					env,
				});
				expect(create19a.exitCode).toBe(1);
				const create19aPayload = JSON.parse(create19a.stdout) as { ok?: boolean; error?: string };
				expect(create19aPayload.ok).toBe(false);
				expect(create19aPayload.error).toContain(
					"--model is not supported for the Cline agent — use --cline-model instead.",
				);

				// task create with --model and no --agent-id under default Cline config (fresh-install
				// user path on create). No taskId exists yet, so the explicit-form wording is reused.
				const createImplicitCline = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Implicit cline create",
						"--project-path",
						projectPath,
						"--model",
						"gpt-5.4",
					],
					cwd: projectPath,
					env,
				});
				expect(createImplicitCline.exitCode).toBe(1);
				const createImplicitClinePayload = JSON.parse(createImplicitCline.stdout) as {
					ok?: boolean;
					error?: string;
				};
				expect(createImplicitClinePayload.ok).toBe(false);
				expect(createImplicitClinePayload.error).toContain(
					"--model is not supported for the Cline agent — use --cline-model instead.",
				);

				// 19b setup: create a Cline-agent card (no --model)
				const cline19bSetup = await runCliCommandAndCollectOutput({
					args: [
						"task",
						"create",
						"--prompt",
						"Test 19b setup",
						"--project-path",
						projectPath,
						"--agent-id",
						"cline",
					],
					cwd: projectPath,
					env,
				});
				expect(cline19bSetup.exitCode).toBe(0);
				const cline19bPayload = JSON.parse(cline19bSetup.stdout) as {
					ok?: boolean;
					task?: { id?: string; agentId?: string };
				};
				expect(cline19bPayload.task?.agentId).toBe("cline");
				const cline19bId = cline19bPayload.task?.id ?? "";

				// 19b: update card with task.agentId === cline, no --agent-id → reject (implicit form)
				const update19b = await runCliCommandAndCollectOutput({
					args: ["task", "update", "--task-id", cline19bId, "--project-path", projectPath, "--model", "gpt-5.4"],
					cwd: projectPath,
					env,
				});
				expect(update19b.exitCode).toBe(1);
				const update19bPayload = JSON.parse(update19b.stdout) as { ok?: boolean; error?: string };
				expect(update19bPayload.ok).toBe(false);
				expect(update19bPayload.error).toContain(
					`Task "${cline19bId}" uses the Cline agent; --model is not supported — use --cline-model instead.`,
				);

				// 19c setup: create a card without --agent-id (default config = cline → fresh-install user path)
				const cline19cSetup = await runCliCommandAndCollectOutput({
					args: ["task", "create", "--prompt", "Test 19c setup", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(cline19cSetup.exitCode).toBe(0);
				const cline19cPayload = JSON.parse(cline19cSetup.stdout) as {
					ok?: boolean;
					task?: { id?: string; agentId?: string };
				};
				expect(cline19cPayload.task?.agentId).toBeUndefined();
				const cline19cId = cline19cPayload.task?.id ?? "";

				// 19c: update card with task.agentId === undefined and default config (cline) → reject (implicit form)
				const update19c = await runCliCommandAndCollectOutput({
					args: ["task", "update", "--task-id", cline19cId, "--project-path", projectPath, "--model", "gpt-5.4"],
					cwd: projectPath,
					env,
				});
				expect(update19c.exitCode).toBe(1);
				const update19cPayload = JSON.parse(update19c.stdout) as { ok?: boolean; error?: string };
				expect(update19cPayload.ok).toBe(false);
				expect(update19cPayload.error).toContain(
					`Task "${cline19cId}" uses the Cline agent; --model is not supported — use --cline-model instead.`,
				);
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("accepts --model when selectedAgentId overrides default Cline (case 19d)", { timeout: 60_000 }, async () => {
		const { path: homeDir, cleanup: cleanupHome } = createTempDir("kanban-home-task-model-19d-");
		const { path: projectPath, cleanup: cleanupProject } = createTempDir("kanban-project-task-model-19d-");

		try {
			initGitRepository(projectPath);
			writeFileSync(join(projectPath, "README.md"), "# Model 19d Test\n", "utf8");
			commitAll(projectPath, "init");

			// Pre-write the global runtime config so selectedAgentId === codex before the server starts.
			const globalConfigDir = join(homeDir, ".cline", "kanban");
			mkdirSync(globalConfigDir, { recursive: true });
			writeFileSync(join(globalConfigDir, "config.json"), JSON.stringify({ selectedAgentId: "codex" }), "utf8");

			const port = String(await getAvailablePort());
			const env = createGitTestEnv({
				HOME: homeDir,
				USERPROFILE: homeDir,
				KANBAN_RUNTIME_PORT: port,
			});

			const serverProcess = spawn(
				process.execPath,
				[
					"--require",
					resolveShutdownIpcHookPath(),
					"--import",
					resolveTsxLoaderImportSpecifier(),
					resolve(process.cwd(), "src/cli.ts"),
					"--no-open",
				],
				{
					cwd: projectPath,
					env,
					stdio: ["ignore", "pipe", "pipe", "ipc"],
				},
			);

			try {
				await waitForServerStart(serverProcess);

				// Create a card without --agent-id; card.agentId should be undefined.
				const created = await runCliCommandAndCollectOutput({
					args: ["task", "create", "--prompt", "Test 19d", "--project-path", projectPath],
					cwd: projectPath,
					env,
				});
				expect(created.exitCode).toBe(0);
				const createdPayload = JSON.parse(created.stdout) as {
					ok?: boolean;
					task?: { id?: string; agentId?: string };
				};
				expect(createdPayload.task?.agentId).toBeUndefined();
				const taskId = createdPayload.task?.id ?? "";

				// 19d: task.agentId === undefined + selectedAgentId === codex + --model → ACCEPT
				const updated = await runCliCommandAndCollectOutput({
					args: ["task", "update", "--task-id", taskId, "--project-path", projectPath, "--model", "gpt-5.4"],
					cwd: projectPath,
					env,
				});
				expect(updated.exitCode).toBe(0);
				const updatedPayload = JSON.parse(updated.stdout) as {
					ok?: boolean;
					task?: { model?: string };
				};
				expect(updatedPayload.ok).toBe(true);
				expect(updatedPayload.task?.model).toBe("gpt-5.4");
			} finally {
				await requestGracefulShutdown(serverProcess);
				const stopped = await waitForExit(serverProcess, 5_000);
				if (!stopped) {
					serverProcess.kill("SIGKILL");
					await waitForExit(serverProcess, 5_000);
				}
			}
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});
});
