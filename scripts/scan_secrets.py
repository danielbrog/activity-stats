"""Scans for secrets and account-specific values, without ever printing them.

Usage, from the project root:

    python -I scripts/scan_secrets.py [base]
        Every line added since `base` (default `main`): committed, staged, unstaged and
        untracked alike, except `.idea/`.
    python -I scripts/scan_secrets.py --pre-push
        Every commit about to be pushed that GitHub doesn't have yet, one by one, so a value
        added in one commit and removed in the next is still found. Covers commit messages,
        author details and the names of files, branches and tags too. Only `.githooks/pre-push` runs it this way.

Reports each match as `file:line  kind`. The matched text is never shown, so the output is
safe to paste anywhere. The last line is `CLEAN` (exit 0), the number of findings (exit 1) or
`NOT SCANNED` and why (exit 2).

Besides fixed patterns (API keys, emails, AWS ids), it searches for every value in the
git-ignored `local.properties`, `keystore.properties` and `backend/cdk.context.json`. Those
files hold the real account-specific values and the release key's passwords; this script
reads them so no person or agent has to open them. They are read from the main folder, also
when the scan runs in another worktree of it. If one can't be used, nothing counts as clean.
CI has none of them, so it alone passes `--allow-missing`.
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

PATTERNS = {
    "Google API key": re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    "AWS access key": re.compile(r"\b(AKIA|ASIA)[0-9A-Z]{16}\b"),
    "email address": re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    "Cognito domain": re.compile(r"[a-z0-9-]+\.auth\.[a-z0-9-]+\.amazoncognito\.com"),
    "API Gateway URL": re.compile(r"[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com"),
    "Cognito pool id": re.compile(r"\b[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]{6,}\b"),
    "12-digit number (AWS account id?)": re.compile(r"(?<!\d)\d{12}(?!\d)"),
}

# Addresses that are fine to commit: examples, and git's own attribution lines.
ALLOWED_EMAILS = {"noreply@anthropic.com", "noreply@github.com", "alerts@example.com"}
ALLOWED_EMAIL_DOMAINS = {"example.com", "example.test", "example.org", "users.noreply.github.com"}

# Files whose 12-digit numbers are known not to be account ids.
NUMBER_OK_FILES = re.compile(r"^app/schemas/.*\.json$")  # Room's identityHash


PRIVATE_FILES = ("local.properties", "keystore.properties", "backend/cdk.context.json")

NO_COMMIT = re.compile(r"^0+$")  # git's "nothing here" id, for a new or deleted branch


class NotScanned(Exception):
    """The scan couldn't be done properly. The message never holds a value."""


def git(*args: str) -> str:
    # Decoded here, not by subprocess, which would also turn a lone \r into a new line and so
    # cut an added line in two.
    result = subprocess.run(["git", *args], capture_output=True, check=True)
    return result.stdout.decode("utf-8", errors="replace")


def main_folder() -> Path:
    """The clone's main folder. Git always lists it first, whichever worktree asks."""
    return Path(git("worktree", "list", "--porcelain").split("\n")[0].removeprefix("worktree "))


def private_values(folder: Path, name: str) -> dict[str, str]:
    """Usable values in one private file, by name. Empty when the file is missing."""
    try:
        text = (folder / name).read_text(encoding="utf-8-sig")
        return context_values(text) if name.endswith(".json") else property_values(name, text)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, AttributeError) as error:
        # `from None`: only the kind of error may show, never what was being read.
        raise NotScanned(f"{name} couldn't be read ({type(error).__name__})") from None


def property_values(name: str, text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in text.splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = (part.strip() for part in line.split("=", 1))
            # sdk.dir is a path on this PC, not a secret. Of the signing values only the
            # passwords are: an alias like "upload" would match ordinary words.
            secret = key.endswith("Password") if name == "keystore.properties" else key != "sdk.dir"
            if secret and len(value) >= 6:
                values[f"{name} {key}"] = value
    return values


def context_values(text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for key, value in json.loads(text).items():
        if isinstance(value, str) and len(value) >= 6:
            values[f"cdk.context.json {key}"] = value
            # An email's name part alone can still identify someone.
            if "@" in value and len(value.split("@")[0]) >= 4:
                values[f"cdk.context.json {key} (name part)"] = value.split("@")[0]
    return values


def local_values(allow_missing: bool = False) -> dict[str, str]:
    """Values from the main folder's private files, plus this folder's own. Never printed."""
    main, here = main_folder(), Path.cwd()
    values: dict[str, str] = {}
    missing = []
    for name in PRIVATE_FILES:
        found = private_values(main, name)
        if not found:
            missing.append(name)
        values.update(found)
        if here.resolve() != main.resolve():
            # Kept beside the main folder's value, never instead of it.
            values.update({f"{key} (this folder)": value
                           for key, value in private_values(here, name).items()
                           if found.get(key) != value})
    if missing and not allow_missing:
        raise NotScanned(f"no usable values in the main folder's {', '.join(missing)}")
    if missing:
        print(f"Not checked, no usable values: {', '.join(missing)}")
    return values


def added_in(diff: str):
    """(file, line number, text) for every added line in a diff made with --unified=0."""
    path, number = None, 0
    for line in diff.split("\n"):
        if line.startswith("+++ "):
            path = line[6:] if line.startswith("+++ b/") else None
        elif line.startswith("@@"):
            number = int(re.search(r"\+(\d+)", line).group(1))
        elif line.startswith("+") and path:
            yield path, number, line[1:]
            number += 1


def added_lines(base: str):
    """(file, line number, text) for every line added since base, including uncommitted work."""
    # The staged version is compared too: it is what gets committed, and the file on disk may
    # have changed since. The dict drops the lines both have.
    yield from dict.fromkeys(
        line for staged in ([], ["--cached"])
        for line in added_in(git("diff", *staged, "--unified=0", "--no-color", base)))
    for path in git("ls-files", "--others", "--exclude-standard").splitlines():
        if path.startswith(".idea/"):
            continue
        try:
            text = Path(path).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue  # binary or unreadable: nothing to scan as text
        for number, line in enumerate(text.splitlines(), start=1):
            yield path, number, line


def is_allowed(kind: str, match: str, path: str) -> bool:
    if kind == "email address":
        return match.lower() in ALLOWED_EMAILS or match.lower().split("@")[1] in ALLOWED_EMAIL_DOMAINS
    if kind.startswith("12-digit"):
        return bool(NUMBER_OK_FILES.match(path))
    return False


def kinds_in(text: str, path: str, secrets: dict[str, str]) -> set[str]:
    """What was found in the text, by kind. The matched text itself goes no further."""
    kinds = {kind for kind, pattern in PATTERNS.items()
             if any(not is_allowed(kind, match.group(0), path) for match in pattern.finditer(text))}
    return kinds | {f"value of {name}" for name, value in secrets.items() if value in text}


def scan_lines(lines, secrets: dict[str, str]) -> tuple[int, set[tuple[str, int, str]]]:
    """How many lines were scanned, and the findings as (file, line number, kind)."""
    scanned, findings = 0, set()
    for path, number, text in lines:
        scanned += 1
        for kind in kinds_in(text, path, secrets):
            # A file's name can hold a value too, and must not be printed then.
            shown = "(file name hidden)" if kinds_in(path, path, secrets) else path
            findings.add((shown, number, kind))
    return scanned, findings


def scan_changes(base: str, allow_missing: bool) -> list[str]:
    """Findings in everything added since base."""
    secrets = local_values(allow_missing)
    scanned, findings = scan_lines(added_lines(base), secrets)
    print(f"Scanned {scanned} added lines since {base}, checking {len(PATTERNS)} patterns "
          f"and {len(secrets)} local values.")
    return [f"{path}:{number}  {kind}" for path, number, kind in sorted(findings)]


def tag_texts(oid: str):
    """The text of an annotated tag, and of any tag it points to. Nothing for a commit."""
    while git("cat-file", "-t", oid).strip() == "tag":
        # The first line is the id it points to: skipped, as a run of digits in it could look
        # like an account id.
        target, text = git("cat-file", "tag", oid).split("\n", 1)
        yield oid, text
        oid = target.removeprefix("object ")


def has_commit(oid: str) -> bool:
    return subprocess.run(["git", "cat-file", "-e", f"{oid}^{{commit}}"], capture_output=True).returncode == 0


def unpublished_commits(tips: list[str], replaced: list[str]) -> list[str]:
    """Commits in tips that GitHub doesn't have, oldest first. `replaced` is what the pushed
    branches point to there now."""
    # Without this, a branch deleted on GitHub would still count as published here.
    try:
        git("fetch", "--quiet", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*")
    except subprocess.CalledProcessError:
        raise NotScanned("couldn't ask GitHub (origin) which commits it already has") from None
    published = [oid for oid in replaced if has_commit(oid)]
    return git("rev-list", "--reverse", *tips, "--not", "--remotes=origin", *published).split()


def scan_commit(commit: str, secrets: dict[str, str]) -> list[str]:
    """Findings in one commit: its added lines, file names, message and author details."""
    # A merge is compared with its first parent, so whatever it brings in is scanned.
    show = ("show", "--no-show-signature", "--no-color", "--diff-merges=first-parent")
    _, findings = scan_lines(added_in(git(*show, "--format=", "--unified=0", commit)), secrets)
    found = [f"{path}:{number}  {kind}" for path, number, kind in sorted(findings)]
    # Not deleted files: removing a badly named one must stay possible.
    names = git(*show, "--format=", "--name-only", "-z", "--diff-filter=d", commit)
    found += sorted({f"(file name hidden)  {kind}"
                     for name in names.split("\0") for kind in kinds_in(name, name, secrets)})
    details = git(*show, "--no-patch", "--format=%an%n%ae%n%cn%n%ce%n%B", commit)
    found += [f"message or author details  {kind}" for kind in sorted(kinds_in(details, "", secrets))]
    return [f"commit {commit[:7]}  {finding}" for finding in found]


def scan_push(refs: str) -> list[str]:
    """Findings in every commit about to be pushed. `refs` is what git tells a pre-push hook:
    a `<local ref> <local id> <remote ref> <remote id>` line for each branch or tag."""
    # From the right, because a local ref can be an expression with spaces in it.
    pushed = [line.rsplit(" ", 3) for line in refs.splitlines()]
    tips = [local for _, local, _, _ in pushed if not NO_COMMIT.match(local)]
    if not tips:
        print("Nothing to scan: no commits are being pushed.")
        return []
    if not all(has_commit(tip) for tip in tips):
        raise NotScanned("something being pushed isn't a commit")
    secrets = local_values()
    commits = unpublished_commits(tips, [remote for *_, remote in pushed if not NO_COMMIT.match(remote)])
    found = [f"branch or tag name  {kind}" for _, local, name, _ in pushed if not NO_COMMIT.match(local)
             for kind in sorted(kinds_in(name, "", secrets))]
    found += [f"tag {oid[:7]}  {kind}" for tip in tips for oid, text in tag_texts(tip)
              for kind in sorted(kinds_in(text, "", secrets))]
    for commit in commits:
        found += scan_commit(commit, secrets)
    print(f"Scanned {len(commits)} commits that aren't on GitHub yet, checking {len(PATTERNS)} "
          f"patterns and {len(secrets)} local values.")
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description="Scans for secrets without printing them.")
    parser.add_argument("base", nargs="?", default="main")
    parser.add_argument("--pre-push", action="store_true")
    parser.add_argument("--allow-missing", action="store_true", help="for CI only")
    args = parser.parse_args()
    # A file name the console can't show must not stop the report.
    sys.stdout.reconfigure(errors="replace")
    try:
        if args.pre_push:
            findings = scan_push(sys.stdin.buffer.read().decode("utf-8", errors="replace"))
        else:
            findings = scan_changes(args.base, args.allow_missing)
    except NotScanned as reason:
        print(f"NOT SCANNED: {reason}.")
        return 2
    except subprocess.CalledProcessError as error:
        print(f"NOT SCANNED: git {error.cmd[1]} failed.")
        return 2
    for finding in findings:
        print(f"  {finding}")
    print("CLEAN" if not findings else f"{len(findings)} finding(s); values not shown.")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
