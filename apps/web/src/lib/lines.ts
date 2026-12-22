/** 多行输入框里一行一项；空行忽略。 */
export const linesOf = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);
