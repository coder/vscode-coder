"""Exercise the release workflow's shell guards with disposable local Git refs."""

import os
from pathlib import Path
import subprocess
import tempfile

import yaml


workflow = Path(__file__).resolve().parents[1] / ".github/workflows/release.yaml"
jobs = yaml.safe_load(workflow.read_text())["jobs"]


def step(job, name):
    return next(s["run"] for s in jobs[job]["steps"] if s.get("name") == name)


with tempfile.TemporaryDirectory() as repo:
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo, text=True).strip()

    git("init", "-q", "-b", "main")
    git("config", "user.email", "release@example.invalid")
    git("config", "user.name", "Release test")
    commits = {}
    for version in ("1.0.0", "1.0.1", "1.0.2", "1.0.3"):
        (Path(repo) / "package.json").write_text('{"version": "%s"}' % version)
        git("add", "package.json")
        git("commit", "-qm", f"Release v{version} (prerelease=true)")
        commits[version] = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/main", commits["1.0.3"])

    output = Path(repo) / "outputs"

    def run(script, version, prerelease, *, commit=None, error=None):
        output.write_text("")
        env = dict(os.environ, VERSION="v" + version, COMMIT=commit or commits[version],
                   PRERELEASE=prerelease, GITHUB_REF="refs/heads/main",
                   GITHUB_SHA=commits["1.0.3"], GITHUB_OUTPUT=str(output),
                   GITHUB_REPOSITORY="coder/vscode-coder")
        result = subprocess.run(["bash", "-c", script], cwd=repo, env=env,
                                capture_output=True, text=True)
        if error:
            assert result.returncode and error in result.stdout, (
                version, prerelease, result.returncode, result.stdout, result.stderr
            )
        else:
            result.check_returncode()
        return dict(line.split("=", 1) for line in output.read_text().splitlines())

    validate = step("validate", "Check the request")
    check = step("approve", "Check the tag")
    git("tag", "-am", "Release v1.0.0", "v1.0.0", commits["1.0.0"])
    for pre in ("true", "false"):
        run(check, "1.0.0", pre, error="channel")
    for version, pre in (("1.0.1", "true"), ("1.0.2", "false")):
        run(validate, version, pre)
        assert run(check, version, pre)["create"] == "true"

    # The higher version is allocated first. Approval must see it, not the preflight state.
    for version, pre, opposite in (("1.0.2", "false", "true"), ("1.0.3", "true", "false")):
        decision = run(check, version, pre)
        git("tag", "-am", decision["message"], "v" + version, commits[version])
        assert run(check, version, pre)["create"] == "false"
        run(check, version, opposite, error="channel")
    run(check, "1.0.1", "true", error="not newer")
    # A lightweight tag must not inherit a channel from the commit message.
    git("tag", "v1.0.1", commits["1.0.1"])
    run(check, "1.0.1", "true", error="channel")
    run(check, "1.0.2", "false", commit=commits["1.0.1"], error="not at")

# Independent of job arrival order, every allocator must share a non-cancelling queue.
lock = jobs["approve"]["concurrency"]
assert lock["group"] and ("${{" not in lock["group"] or lock["group"] == "${{ github.workflow }}")
assert lock["queue"] == "max" and not lock.get("cancel-in-progress")

print("Release tag checks passed")
