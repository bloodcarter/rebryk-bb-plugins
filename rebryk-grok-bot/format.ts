// Approval previews and imported user messages must stay literal, even
// when they contain formatting that could hide part of the quoted text.
export function quote(text: string) {
  const prose = text.replace(/\[[1-4]\]/g, "");
  if (
    /^[\p{L}\p{N}\p{M}\p{Extended_Pictographic} \n.,·:;!?…"'’“”–—()-]+$/u.test(
      prose,
    ) &&
    !text.includes("](") &&
    !text.includes("]:") &&
    !text.includes("::")
  )
    return text.replace(/^/gm, "> ");
  return codeBlock(text);
}

function codeBlock(text: string) {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(
    runs.reduce((n, run) => Math.max(n, run.length + 1), 3),
  );
  return `${fence}\n${text}\n${fence}`;
}

// BB renders assistant Markdown with plugins enabled. Preserve ordinary
// formatting but never let a remote reply load an image, HTML or a BB embed.
export function replyText(text: string) {
  const lines = text.split(/\r\n?|\n/);
  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^(`{3,}|~{3,})[^`~]*$/)?.[1];
    if (fence) {
      const start = ++i;
      while (i < lines.length) {
        const line = lines[i].trimEnd();
        if (line.startsWith(fence) && /^(`+|~+)$/.test(line)) break;
        i++;
      }
      // Omit the language, which can select an executable fence renderer.
      result.push(codeBlock(lines.slice(start, i).join("\n")));
    } else {
      result.push(
        lines[i].replace(
          /(?<!!)\[[^\[\]<>\\`$~:]{1,160}\]\(https:\/\/[^\s<>()\[\]\\`]+\)|\\|<|\[|:{2,}|\${2,}|`{3,}|~{3,}/g,
          (run) =>
            run.startsWith("[") && run.length > 1
              ? run
              : run.replace(/./g, "\\$&"),
        ),
      );
    }
  }
  return result.join("\n");
}
