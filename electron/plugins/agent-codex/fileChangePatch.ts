// Adapted from t3code CodexAdapter (MIT, © 2026 T3 Tools Inc.; see steerReceipts.ts).
export interface RawFileChange {
  path?: string;
  diff?: string;
  kind?: { type?: string; move_path?: string | null };
}

function quoteGitPatchPath(path: string): string {
  return /["\\\x00-\x1f]/.test(path) ? JSON.stringify(path) : path;
}

// Always quoted, so whitespace in a path stays inside its token.
function quotedPatchPath(path: string): string {
  const quoted = quoteGitPatchPath(path);
  return quoted.startsWith('"') ? quoted : `"${quoted}"`;
}

// Diff parsers split at Git headers once one exists, so each file of a multi-file patch needs its own.
export function codexFileChangePatch(changes: ReadonlyArray<RawFileChange>): string {
  return changes
    .map(({ path = "unknown", kind = {}, diff = "" }) => {
      if (!kind.type) kind = { ...kind, type: "update" };
      const oldPath = path;
      const newPath = (kind.type === "update" && kind.move_path) || path;
      // Without Git's rename headers, Pierre shows a move as an edit of the new path.
      const rename =
        newPath === oldPath
          ? ""
          : `similarity index ${/^@@/m.test(diff) ? 0 : 100}%\nrename from ${quoteGitPatchPath(oldPath)}\nrename to ${quoteGitPatchPath(newPath)}\n`;
      const git = `diff --git ${quotedPatchPath(`a/${oldPath}`)} ${quotedPatchPath(`b/${newPath}`)}\n${rename}`;
      if (kind.type === "update" && diff.startsWith("diff --git ")) {
        return rename && !/^rename from /m.test(diff) ? git + diff.slice(diff.indexOf('\n') + 1) : diff;
      }
      if (kind.type === "update" && diff.startsWith("--- ")) return `${git}${diff}`;
      let hunks = diff;
      // Codex records added and deleted files as their raw contents; Git gives an empty one no hunk.
      if (kind.type !== "update" && diff.length > 0) {
        const lines = diff.split("\n");
        const hasFinalNewline = diff.endsWith("\n");
        if (hasFinalNewline) lines.pop();
        const added = kind.type === "add";
        const range = `1,${lines.length}`;
        hunks = `@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@\n${lines.map((line) => `${added ? "+" : "-"}${line}`).join("\n")}\n${hasFinalNewline ? "" : "\\ No newline at end of file\n"}`;
      }
      const before = kind.type === "add" ? "/dev/null" : quotedPatchPath(`a/${oldPath}`);
      const after = kind.type === "delete" ? "/dev/null" : quotedPatchPath(`b/${newPath}`);
      const mode =
        kind.type === "update"
          ? ""
          : `${kind.type === "add" ? "new" : "deleted"} file mode 100644\n`;
      return `${git}${mode}--- ${before}\n+++ ${after}\n${hunks}`;
    })
    .map((section) => (section.endsWith("\n") ? section : `${section}\n`))
    .join("");
}

export function buildFileChangeArtifacts(changes: RawFileChange[]) {
  const patch = codexFileChangePatch(changes);
  const summary = changes.map(c => c.kind?.move_path ? c.path + ' → ' + c.kind.move_path : c.path).join(', ');
  return { summary, patch };
}
