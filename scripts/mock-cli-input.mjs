// Embedded in generated mock CLIs that supply renderComposer and submitPrompt.
export const mockCliInputSource = String.raw`let buffer = '';
let composedPrompt = '';
let bracketedPaste = false;
const bracketedPasteStart = '\u001b[200~';
const bracketedPasteEnd = '\u001b[201~';

// Match the interactive CLI: canonical TTY input truncates lines above 4095 bytes.
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (;;) {
    if (bracketedPaste) {
      const pasteEnd = buffer.indexOf(bracketedPasteEnd);
      if (pasteEnd < 0) return;
      composedPrompt += buffer.slice(0, pasteEnd);
      buffer = buffer.slice(pasteEnd + bracketedPasteEnd.length);
      bracketedPaste = false;
      continue;
    }

    const pasteStart = buffer.indexOf(bracketedPasteStart);
    const lineBreak = /[\r\n]/.exec(buffer);
    if (pasteStart >= 0 && (!lineBreak || pasteStart < lineBreak.index)) {
      composedPrompt += buffer.slice(0, pasteStart);
      buffer = buffer.slice(pasteStart + bracketedPasteStart.length);
      bracketedPaste = true;
      continue;
    }
    if (!lineBreak) { renderComposer(composedPrompt + buffer); return; }

    composedPrompt += buffer.slice(0, lineBreak.index);
    const delimiter = lineBreak[0];
    buffer = buffer.slice(lineBreak.index + delimiter.length);
    // 同一个 Enter 可能以 CRLF 到达，只消费配对的第二个字节。
    if ((delimiter === '\r' && buffer.startsWith('\n')) || (delimiter === '\n' && buffer.startsWith('\r'))) {
      buffer = buffer.slice(1);
    }
    // tmux 下 Claude family 用「反斜杠 + Enter」表达 composer 软换行；
    // 这里只累积，最后一个没有反斜杠的 Enter 才算真正提交一轮。
    if (composedPrompt.endsWith('\\')) {
      composedPrompt = composedPrompt.slice(0, -1) + '\n';
      renderComposer(composedPrompt);
      continue;
    }
    const prompt = composedPrompt;
    composedPrompt = '';
    submitPrompt(prompt);
    // submitPrompt already painted the submitted or waiting state. Do not
    // immediately repaint an empty composer when this chunk has no more bytes.
    if (!buffer) return;
  }
});
process.stdin.resume();`;
