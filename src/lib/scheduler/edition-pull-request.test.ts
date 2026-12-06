import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const date = "2026-12-06";
const head = `ai/edition-${date}`;
const edition = `editions/edition_${date}/index.md`;
const script = resolve("scripts/scheduler/open-edition-pr.sh");
const gitEnvironment = { ...process.env };
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], {
	encoding: "utf8",
})
	.trim()
	.split("\n")) {
	delete gitEnvironment[name];
}

let directory: string;
let remote: string;
let workspace: string;
let bin: string;
let calls: string;

function git(...args: string[]) {
	return execFileSync("git", args, {
		cwd: workspace,
		encoding: "utf8",
		env: gitEnvironment,
	}).trim();
}

function run(overrides: Record<string, string> = {}) {
	return spawnSync("bash", [script, date], {
		cwd: workspace,
		encoding: "utf8",
		env: {
			...gitEnvironment,
			PATH: `${bin}:${process.env.PATH}`,
			GITHUB_REF: "refs/heads/main",
			GITHUB_REPOSITORY: "example/news",
			GH_LOG: calls,
			EXISTING_PR: "",
			CREATE_STATUS: "0",
			...overrides,
		},
	});
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "edition-pr-"));
	remote = join(directory, "remote.git");
	workspace = join(directory, "workspace");
	bin = join(directory, "bin");
	calls = join(directory, "gh.log");
	mkdirSync(bin);
	mkdirSync(workspace);
	git("init", "--bare", "--initial-branch=main", remote);
	git("init", "--initial-branch=main");
	git("config", "user.name", "Edition test");
	git("config", "user.email", "edition-test@example.test");
	git("config", "core.hooksPath", bin);
	git("remote", "add", "origin", remote);
	git("commit", "--allow-empty", "-m", "Initialize main");
	git("push", "origin", "main");
	mkdirSync(join(workspace, `editions/edition_${date}`), { recursive: true });
	writeFileSync(join(workspace, edition), "# Edition\n");
	writeFileSync(
		join(workspace, "private-notes.txt"),
		"not part of the edition\n",
	);
	writeFileSync(calls, "");
	writeFileSync(
		join(bin, "gh"),
		`#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GH_LOG"
case "$1 $2" in
  'pr list') printf '%s' "$EXISTING_PR" ;;
  'pr create') exit "$CREATE_STATUS" ;;
  *) exit 99 ;;
esac
`,
		{ mode: 0o755 },
	);
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("edition pull request", () => {
	it("pushes only the requested edition to a dated branch and opens a PR", () => {
		const originalMain = git("rev-parse", "HEAD");
		const result = run();
		expect(result.status, result.stderr).toBe(0);
		expect(git("--git-dir", remote, "rev-parse", "main")).toBe(
			originalMain,
		);
		expect(
			git("--git-dir", remote, "ls-tree", "-r", "--name-only", head),
		).toBe(edition);
		expect(readFileSync(calls, "utf8")).toContain(
			`pr create --repo example/news --base main --head ${head}`,
		);
	});

	it("does not push again when a pull request already exists", () => {
		const result = run({ EXISTING_PR: "https://example.test/pull/42" });
		expect(result.status, result.stderr).toBe(0);
		expect(
			git("ls-remote", "--heads", "origin", `refs/heads/${head}`),
		).toBe("");
		expect(readFileSync(calls, "utf8")).not.toContain("pr create");
	});

	it("rejects runs from outside main before contacting GitHub", () => {
		const result = run({ GITHUB_REF: "refs/heads/ai/preview" });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("default branch");
		expect(readFileSync(calls, "utf8")).toBe("");
	});

	it("removes only its own remote branch when PR creation fails", () => {
		const result = run({ CREATE_STATUS: "1" });
		expect(result.status).not.toBe(0);
		expect(readFileSync(calls, "utf8")).toContain("pr create");
		expect(
			git("ls-remote", "--heads", "origin", `refs/heads/${head}`),
		).toBe("");
	});
});

it.each([
	{
		mode: "EXECUTE",
		acceptanceStatus: "0",
		output: `edition_date=${date}\n`,
	},
	{ mode: "EXECUTE", acceptanceStatus: "1", output: null },
	{ mode: "VALIDATE", acceptanceStatus: "0", output: null },
])(
	"emits the edition date for $mode only after acceptance succeeds ($acceptanceStatus)",
	({ mode, acceptanceStatus, output }) => {
		const scheduler = join(workspace, "scripts", "scheduler");
		const outputFile = join(directory, "output");
		mkdirSync(scheduler, { recursive: true });
		copyFileSync(
			resolve("scripts/scheduler/run-daily-edition.sh"),
			join(scheduler, "run-daily-edition.sh"),
		);
		for (const path of [
			"package.json",
			"scripts/run-workflow.ts",
			"scripts/run-acceptance.ts",
		]) {
			writeFileSync(join(workspace, path), "");
		}
		writeFileSync(
			join(bin, "pnpm"),
			`#!/usr/bin/env bash
if [[ "+$3" == +*/run-acceptance.ts ]]; then
    exit "$ACCEPTANCE_STATUS"
fi
`,
			{ mode: 0o755 },
		);
		const result = spawnSync(
			"bash",
			[join(scheduler, "run-daily-edition.sh")],
			{
				cwd: workspace,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					CORRELATION_ID: "edition-pr-test",
					EDITION_DATE: date,
					EXECUTION_MODE: mode,
					EDITION_SCHEDULER_ENABLED: "true",
					EDITION_DEPLOYMENT_AUTHORIZED: "true",
					EDITION_PUBLICATION_AUTHORIZED: "true",
					GITHUB_OUTPUT: outputFile,
					ACCEPTANCE_STATUS: acceptanceStatus,
				},
			},
		);
		expect(result.status, result.stdout).toBe(Number(acceptanceStatus));
		expect(
			existsSync(outputFile) ? readFileSync(outputFile, "utf8") : null,
		).toBe(output);
	},
);

it("runs the PR step only after a successful production execution on main", () => {
	const workflow = parse(
		readFileSync(".github/workflows/daily-edition.yml", "utf8"),
	) as {
		jobs: Record<
			string,
			{ steps: { if?: string; run?: string; id?: string }[] }
		>;
	};
	const steps = workflow.jobs["daily-edition"].steps;
	const runIndex = steps.findIndex(({ id }) => id === "edition");
	const prIndex = steps.findIndex(({ run }) =>
		run?.includes("open-edition-pr.sh"),
	);
	expect(runIndex).toBeGreaterThanOrEqual(0);
	expect(prIndex).toBeGreaterThan(runIndex);
	expect(steps[prIndex].if).toContain("success()");
	expect(steps[prIndex].if).toContain(
		"steps.edition.outputs.edition_date != ''",
	);
	expect(steps[prIndex].if).toContain("github.ref == 'refs/heads/main'");
});
