"""Tests for scan_secrets.py and the git hooks that run it.

    python -I scripts/test_scan_secrets.py

Runs the real hooks in temporary repos: a main folder with a space in its path, a ticket folder
(a worktree on its own branch) and a local stand-in for GitHub. Every private value is made
up, and every test checks that none of them was printed.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent

MAP_KEY = "made-up-map-key"
PASSWORD = "made-up-password"
ACCOUNT = "made-up-account"
OTHER_KEY = "made-up-other-key"
# In parts, so the hooks don't stop this file for holding an email address.
EMAIL = "rider" + "@" + "made-up.net"
LOOKALIKE = "rider" + "@" + "myexample.com"  # Ends like an allowed domain, but isn't one.
NESTED = "made-up-nested-value"
ACCOUNT_ID = "0000" + "11112222"
# Joined here for the same reason, and so that GitHub's own secret scan doesn't react.
PRIVATE_KEY = "-----BEGIN RSA " + "PRIVATE KEY-----"
TOKENS = ["gh" + "p_" + "a1B2" * 9, "gh" + "s_" + "12_" + "a1B2." * 20 + "x-y", "github" + "_pat_" + "a1B2_" * 16]
AWS_SECRET = "a1B/" * 10
PRIVATE = (MAP_KEY, PASSWORD, ACCOUNT, OTHER_KEY, EMAIL, LOOKALIKE, NESTED, ACCOUNT_ID, PRIVATE_KEY,
           *TOKENS, AWS_SECRET)
UNREADABLE = "not scanned"


class HookTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.main = self.root / "main folder"
        self.ticket = self.root / "ticket"
        self.github = self.root / "github.git"
        # None of this PC's git settings, nor those of a hook this may be running under.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        self.env |= {"GIT_CONFIG_GLOBAL": str(self.root / "gitconfig"), "GIT_CONFIG_NOSYSTEM": "1"}
        self.printed = ""

        self.git("config", "--global", "user.name", "Tester", cwd=self.root)
        self.git("config", "--global", "user.email", "1234+tester@users.noreply.github.com", cwd=self.root)
        self.git("init", "-q", "--bare", "-b", "main", str(self.github), cwd=self.root)
        self.git("init", "-q", "-b", "main", str(self.main), cwd=self.root)
        self.git("remote", "add", "origin", str(self.github))
        self.write(".gitignore", "local.properties\nkeystore.properties\nbackend/cdk.context.json\n")
        self.commit("Before the hooks")
        self.git("branch", "old")
        shutil.copytree(PROJECT / ".githooks", self.main / ".githooks")
        (self.main / "scripts").mkdir()
        shutil.copy(PROJECT / "scripts/scan_secrets.py", self.main / "scripts")
        self.write("local.properties", f"sdk.dir=/some/path\nMAPS_API_KEY={MAP_KEY}\n")
        self.write("keystore.properties", f"keyAlias=upload\nstorePassword={PASSWORD}\n")
        self.write("backend/cdk.context.json", json.dumps({"account": ACCOUNT}))
        self.git("config", "core.hooksPath", ".githooks")
        self.commit("Add the hooks")
        self.git("push", "-q", "origin", "main")
        self.git("worktree", "add", "-q", "-b", "work", str(self.ticket))

    def tearDown(self):
        for value in PRIVATE:
            self.assertFalse(value in self.printed, "a private value was printed")

    def git(self, *args, cwd=None, stopped_by=None):
        """Runs git. It must succeed, or with `stopped_by` fail and print that text."""
        result = subprocess.run(["git", *args], cwd=cwd or self.main, env=self.env,
                                capture_output=True, text=True, encoding="utf-8")
        output = result.stdout + result.stderr
        self.printed += output
        if stopped_by is None:
            self.assertEqual(result.returncode, 0, output)
        else:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertIn(stopped_by, output)
        return output

    def write(self, name, text, folder=None):
        path = (folder or self.main) / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def commit(self, message, folder=None, **expect):
        self.git("add", ".", cwd=folder)
        return self.git("commit", "-q", "-m", message, cwd=folder, **expect)

    def commit_unchecked(self, name, text, message="Work", *options):
        """A commit in the ticket folder that no hook looked at."""
        self.write(name, text, self.ticket)
        self.git("add", ".", cwd=self.ticket)
        self.git("-c", "core.hooksPath=no-hooks", "commit", "-q", "-m", message, *options, cwd=self.ticket)

    def push(self, *refs, folder=None, **expect):
        output = self.git("push", "origin", *(refs or ["work"]), cwd=folder or self.ticket, **expect)
        if not expect:
            self.assertIn("CLEAN", output)
        return output

    def on_github(self, ref):
        return self.git("ls-remote", str(self.github), ref).split("\t")[0]


class CommitTest(HookTest):
    def test_ticket_folder_uses_the_main_folders_values(self):
        for value, name in ((MAP_KEY, "MAPS_API_KEY"), (PASSWORD, "storePassword"), (ACCOUNT, "account")):
            self.write("notes.txt", f"first\nhere: {value}\n", self.ticket)
            output = self.commit("Work", self.ticket, stopped_by=name)
            self.assertIn("notes.txt:2", output)

    def test_ordinary_commit_goes_through(self):
        self.write("notes.txt", "nothing private\n", self.ticket)
        self.assertIn("CLEAN", self.commit("Work", self.ticket))

    def test_value_staged_then_removed_from_the_file(self):
        self.write("notes.txt", MAP_KEY, self.ticket)
        self.git("add", ".", cwd=self.ticket)
        self.write("notes.txt", "", self.ticket)
        self.git("commit", "-q", "-m", "Work", cwd=self.ticket, stopped_by="MAPS_API_KEY")

    def test_same_key_with_different_values_checks_both(self):
        self.write("local.properties", f"MAPS_API_KEY={OTHER_KEY}\n", self.ticket)
        for value in (MAP_KEY, OTHER_KEY):
            self.write("notes.txt", value, self.ticket)
            self.commit("Work", self.ticket, stopped_by="MAPS_API_KEY")

    def test_private_file_that_cannot_be_used(self):
        self.write("notes.txt", "nothing private\n", self.ticket)
        cases = {
            "local.properties": [None, b"", b"sdk.dir=/some/path\n", MAP_KEY.encode("utf-16")],
            "keystore.properties": [None, b"keyAlias=upload\n"],
            "backend/cdk.context.json": [None, b"{}", b"[]", f'{{"account": "{ACCOUNT}'.encode()],
        }
        for name, contents in cases.items():
            good = (self.main / name).read_bytes()
            for content in contents:
                with self.subTest(name=name, content=content):
                    (self.main / name).unlink(missing_ok=True)
                    if content is not None:
                        (self.main / name).write_bytes(content)
                    output = self.commit("Work", self.ticket, stopped_by="NOT SCANNED")
                    self.assertIn(name, output)
                    self.assertNotIn("CLEAN\n", output)
            (self.main / name).write_bytes(good)

    def test_ticket_folders_own_file_does_not_hide_a_missing_one(self):
        (self.main / "local.properties").rename(self.ticket / "local.properties")
        self.write("notes.txt", "nothing private\n", self.ticket)
        self.commit("Work", self.ticket, stopped_by="NOT SCANNED")


class PushTest(HookTest):
    def test_value_added_then_removed(self):
        self.commit_unchecked("notes.txt", f"key: {MAP_KEY}\n")
        self.commit_unchecked("notes.txt", "key:\n")
        output = self.push(stopped_by="notes.txt:1  value of local.properties MAPS_API_KEY")
        self.assertIn("1 finding(s)", output)
        self.assertEqual(self.on_github("work"), "")

    def test_ordinary_pushes(self):
        self.commit_unchecked("a.txt", "one\n")
        self.assertIn("Scanned 1 commits", self.push())
        self.commit_unchecked("a.txt", "two\n")
        self.assertIn("Scanned 1 commits", self.push())
        self.commit_unchecked("a.txt", "three\n", "Rewritten", "--amend")
        self.assertIn("Scanned 1 commits", self.push("--force", "work"))
        self.git("tag", "-a", "v1", "-m", "First version", cwd=self.ticket)
        self.assertIn("Scanned 0 commits", self.push("v1"))
        self.push(":work")
        self.assertEqual(self.on_github("work"), "")

    def test_deleting_a_branch_needs_no_private_files(self):
        self.push()
        (self.main / "local.properties").unlink()
        self.push(":work")

    def test_message_author_and_file_name(self):
        for message, name, options, where in (
            (f"About {ACCOUNT}", "a.txt", [], "message or author details  value of"),
            ("Work", "a.txt", ["--author", f"Rider <{EMAIL}>"], "message or author details  email"),
            ("Work", "a.txt", ["--author", f"Rider <{LOOKALIKE}>"], "message or author details  email"),
            ("Work", f"{MAP_KEY}.txt", [], "(file name hidden)  value of"),
        ):
            with self.subTest(where=where, options=options):
                self.commit_unchecked(name, "text\n", message, *options)
                self.push(stopped_by=where)
                self.git("reset", "-q", "--hard", "main", cwd=self.ticket)

    def test_finding_in_a_file_whose_name_holds_a_value(self):
        self.commit_unchecked(f"{MAP_KEY}.txt", f"{PASSWORD}\n")
        self.push(stopped_by="(file name hidden):1  value of keystore.properties storePassword")

    def test_tags(self):
        self.git("tag", "-a", "v1", "-m", f"For {MAP_KEY}", cwd=self.ticket)
        self.git("tag", "-a", "v2", "-m", "Points to v1", "v1", cwd=self.ticket)
        for tag in ("v1", "v2"):
            self.push(tag, stopped_by="MAPS_API_KEY")
        self.commit_unchecked("notes.txt", MAP_KEY)
        self.git("tag", "light", cwd=self.ticket)
        self.push("light", stopped_by="notes.txt:1")
        self.git("tag", "file", "HEAD:notes.txt", cwd=self.ticket)
        self.push("file", stopped_by="NOT SCANNED")

    def test_value_added_while_merging(self):
        self.write("b.txt", "from main\n")
        self.commit("Main moves on")
        self.commit_unchecked("a.txt", "one\n")
        self.git("merge", "-q", "--no-commit", "main", cwd=self.ticket)
        self.commit_unchecked("notes.txt", MAP_KEY, "Merge main")
        self.push(stopped_by="notes.txt:1")

    def test_merge_scans_everything_it_brings_in(self):
        self.write("b.txt", MAP_KEY)
        self.git("add", ".")
        self.git("-c", "core.hooksPath=no-hooks", "commit", "-q", "-m", "Unchecked on main")
        self.git("-c", "core.hooksPath=no-hooks", "push", "-q", "origin", "main")
        self.commit_unchecked("a.txt", "one\n")
        self.git("merge", "-q", "--no-edit", "main", cwd=self.ticket)
        self.push(stopped_by="b.txt:1")

    def test_branch_and_tag_names(self):
        for ref in (f"refs/heads/{MAP_KEY}", f"refs/tags/{MAP_KEY}"):
            self.push(f"work:{ref}", stopped_by="branch or tag name  value of local.properties MAPS_API_KEY")

    def test_commits_the_pushed_branch_already_has_there(self):
        # Not origin, so only the id git gives the hook says what is already there.
        second = str(self.root / "second.git")
        self.git("init", "-q", "--bare", second, cwd=self.root)
        for text in ("one\n", "two\n"):
            self.commit_unchecked("a.txt", text)
            self.assertIn("Scanned 1 commits", self.git("push", second, "work", cwd=self.ticket))

    def test_branch_deleted_on_github_counts_as_unpublished(self):
        self.commit_unchecked("notes.txt", MAP_KEY)
        self.git("-c", "core.hooksPath=no-hooks", "push", "-q", "origin", "work", cwd=self.ticket)
        self.git("branch", "-D", "work", cwd=self.github)
        self.push(stopped_by="notes.txt:1")

    def test_main_moved_on_github(self):
        self.git("clone", "-q", str(self.github), str(self.root / "other"), cwd=self.root)
        self.write("b.txt", "elsewhere\n", self.root / "other")
        self.commit("Elsewhere", self.root / "other")
        self.git("push", "-q", "origin", "main", cwd=self.root / "other")
        self.commit_unchecked("a.txt", "one\n")
        self.assertIn("Scanned 1 commits", self.push())

    def test_github_cannot_be_asked(self):
        self.commit_unchecked("a.txt", "one\n")
        self.git("remote", "set-url", "origin", str(self.root / "gone.git"))
        self.git("push", str(self.github), "work", cwd=self.ticket, stopped_by="NOT SCANNED")

    def test_missing_private_file(self):
        self.commit_unchecked("a.txt", "one\n")
        (self.main / "keystore.properties").unlink()
        self.push(stopped_by="NOT SCANNED")

    def test_absolute_hooks_path_covers_a_branch_without_hooks(self):
        self.git("config", "core.hooksPath", (self.main / ".githooks").as_posix())
        self.git("switch", "-q", "old", cwd=self.ticket)
        self.assertFalse((self.ticket / ".githooks").exists())
        self.write("notes.txt", MAP_KEY, self.ticket)
        self.commit("Work", self.ticket, stopped_by="notes.txt:1")
        self.commit_unchecked("notes.txt", MAP_KEY)
        self.push("old", stopped_by="notes.txt:1")
        self.commit_unchecked("notes.txt", "clean\n", "Work", "--amend")
        self.push("old")


class EveryFileTest(HookTest):
    """Each case is checked at commit, then again at push after a commit no hook looked at."""

    def check(self, files, *expected):
        for name, content in files.items():
            (self.ticket / name).write_bytes(content.encode() if isinstance(content, str) else content)
        outputs = [self.commit("Work", self.ticket, stopped_by="finding(s)")]
        self.git("-c", "core.hooksPath=no-hooks", "commit", "-q", "-m", "Work", cwd=self.ticket)
        outputs.append(self.push(stopped_by="finding(s)"))
        for output in outputs:
            for line in expected:
                with self.subTest(line=line):
                    self.assertIn(line, output)
        return outputs

    def test_files_git_or_the_scan_could_skip(self):
        key = "value of local.properties MAPS_API_KEY"
        outputs = self.check(
            {
                "utf16.txt": f"key: {MAP_KEY}\r\n".encode("utf-16"),
                "binary.db": b"\0\1" + MAP_KEY.encode(),
                "clean.db": b"\0\1\n\0\n\0",
                "latin.txt": b"caf\xe9",
                "marked.md": MAP_KEY,
                ".gitattributes": "*.md -diff\n",
                "caf\u00e9.txt": MAP_KEY,
                "two words.txt": MAP_KEY,
                "plus.txt": f"++ b/other.txt\n{MAP_KEY}\n++ {MAP_KEY}\n",
                "image.png": b"\x89PNG\0\n" + MAP_KEY.encode(),
            },
            f"utf16.txt:1  {key}", f"utf16.txt:1  {UNREADABLE}",
            f"binary.db:1  {key}", f"binary.db:1  {UNREADABLE}",
            f"clean.db:1  {UNREADABLE}", f"latin.txt:1  {UNREADABLE}",
            f"marked.md:1  {key}", f"caf\u00e9.txt:1  {key}", f"two words.txt:1  {key}",
            f"plus.txt:2  {key}", f"plus.txt:3  {key}", f"image.png:2  {key}",
        )
        for output in outputs:
            self.assertNotIn("clean.db:2", output)
            self.assertNotIn(f"image.png:1  {UNREADABLE}", output)

    def test_keys_and_tokens(self):
        lines = [PRIVATE_KEY, *TOKENS, f"AWS_SECRET_ACCESS_KEY={AWS_SECRET}", f'"{AWS_SECRET}"']
        self.check({"notes.txt": "\n".join(lines)}, "notes.txt:1  private key",
                   *(f"notes.txt:{number}  GitHub token" for number in (2, 3, 4)),
                   "notes.txt:5  AWS secret key?", "notes.txt:6  AWS secret key?")

    def test_nested_context_values(self):
        self.write("backend/cdk.context.json", json.dumps({
            "stages": {"prod": [{"name": NESTED}], "number": 7654321},
            f"lookup:account={ACCOUNT_ID}": {"id": OTHER_KEY},
            "zones": {"made-up-home.example": {"id": "made-up-zone-id"}},
            "email": EMAIL,
        }))
        outputs = self.check({"notes.txt": f"{NESTED}\n7654321\n{OTHER_KEY}\n{EMAIL}\nmade-up-zone-id\n"},
                   "notes.txt:1  value of cdk.context.json stages.prod.0.name",
                   "notes.txt:2  value of cdk.context.json stages.number",
                   "notes.txt:3  value of a private file (name ",
                   "notes.txt:4  value of cdk.context.json email (name part)",
                   "notes.txt:5  value of a private file (name ")
        for output in outputs:
            self.assertNotIn("made-up-home", output)

    def test_renamed_file_is_scanned_in_full(self):
        (self.ticket / "image.png").write_bytes("text".encode("utf-16"))
        self.commit("An image may be unreadable", self.ticket)
        self.git("mv", "image.png", "image.db", cwd=self.ticket)
        self.check({}, f"image.db:1  {UNREADABLE}")

    def test_every_address_on_a_line(self):
        lines = [f"ok@example.com_{EMAIL}", f"{EMAIL}_ok@example.com", "x" * 100 + EMAIL]
        self.check({"notes.txt": "\n".join(lines)}, *(f"notes.txt:{n}  email address" for n in (1, 2, 3)))

    def test_image_and_wrapper_go_through(self):
        (self.ticket / "gradle/wrapper").mkdir(parents=True)
        names = ("image.png", "caf\u00e9 map.png", "gradle/wrapper/gradle-wrapper.jar")
        for name in names:
            (self.ticket / name).write_bytes(b"\0\xff\n a" + b"@b.cd \xfe")
        self.assertIn("3 image or Gradle wrapper", self.commit("Images", self.ticket))
        self.push()
        (self.ticket / "utf16.txt").write_bytes("text".encode("utf-16"))
        self.commit("Work", self.ticket, stopped_by=UNREADABLE)
        # Removing or converting one must stay possible.
        self.git("-c", "core.hooksPath=no-hooks", "commit", "-q", "-m", "Work", cwd=self.ticket)
        (self.ticket / "utf16.txt").write_bytes(b"text")
        self.commit("Convert it", self.ticket)


class ScriptTest(HookTest):
    def scan(self, *args):
        result = subprocess.run([sys.executable, "-I", "scripts/scan_secrets.py", *args],
                                cwd=self.main, env=self.env, capture_output=True, text=True, encoding="utf-8")
        self.printed += result.stdout + result.stderr
        return result

    def test_git_settings_hide_nothing(self):
        # Two changes close together, then another file: interHunkContext would join the changes.
        self.write("changed.txt", "1\n2\n3\n4\n5\n6\n")
        self.commit("Before")
        self.write("changed.txt", "1\nb\n3\n4\n5\nf\n")
        self.write(".gitattributes", "*.txt diff=made-up\n")
        self.write("notes.txt", f"one\ntwo\n{MAP_KEY}\n")
        self.git("add", ".")
        for setting in ("diff.noprefix=true", "diff.mnemonicPrefix=true", "diff.dstPrefix=new/",
                        "diff.external=true", "diff.interHunkContext=3", "diff.made-up.textconv=true",
                        "color.ui=always"):
            with self.subTest(setting=setting):
                name, value = setting.split("=")
                self.git("config", name, value)
                self.assertIn("notes.txt:3  value of", self.scan("HEAD").stdout)
                self.git("config", "--unset", name)

    def test_untracked_files(self):
        (self.main / "utf16.txt").write_bytes(MAP_KEY.encode("utf-16"))
        # Git lists a repo inside this one as a folder, which can't be opened as a file.
        self.git("init", "-q", "inner.png")
        self.write("a.txt", "text", self.main / "inner.png")
        result = self.scan("HEAD")
        self.assertEqual(result.returncode, 1)
        for line in ("utf16.txt:1  value of", f"utf16.txt:1  {UNREADABLE}", f"inner.png/:1  {UNREADABLE}"):
            self.assertIn(line, result.stdout)

    def test_allow_missing_is_for_ci(self):
        for name in ("local.properties", "keystore.properties", "backend/cdk.context.json"):
            (self.main / name).unlink(missing_ok=True)
        self.assertEqual(self.scan("main").returncode, 2)
        result = self.scan("--allow-missing", "main")
        self.assertEqual((result.returncode, result.stdout.splitlines()[-1]), (0, "CLEAN"))
        self.write("notes.txt", EMAIL)
        self.assertEqual(self.scan("--allow-missing", "main").returncode, 1)


if __name__ == "__main__":
    unittest.main()
