// Routing and tracking must recognize exactly the same task. Only interpret the
// visible instruction: a forwarded URL or email can contain an unrelated task ID.
export const fold = (text: string) => text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

export function references(text: string) {
  const visible = text.replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)[^\s<>「」。，、！？]+|[a-z\d_.+-]+@[a-z\d.-]+/gi, " \uFFFC ");
  return { message: fold(visible), ids: new Set(visible.split(/[^a-zA-Z0-9_-]+/)) };
}

export function containsTerm(message: string, term: string) {
  if (!term) return false;
  const bound = /[a-z0-9_-]/;
  for (let at = message.indexOf(term); at >= 0; at = message.indexOf(term, at + 1)) {
    if (!(bound.test(term[0]) && bound.test(message.charAt(at - 1))) &&
        !(bound.test(term.at(-1)!) && bound.test(message.charAt(at + term.length)))) return true;
  }
  return false;
}

export function namesTask(message: string, ids: ReadonlySet<string>, row: { id: string; title: string }) {
  if (row.id && ids.has(row.id)) return true;
  const title = fold(row.title);
  return !!title && (message === title || message.startsWith(title + ":") || message.includes("「" + title + "」")
    || message.includes('"' + title + '"') || (title.length >= 6 && containsTerm(message, title)));
}

// A negative instruction about routing must not itself select the named recipient.
// i18n-ignore: these are phrases in user input, not UI strings.
export function declinesRouting(message: string) {
  return /(?:不要|不想|别|不必|无需|禁止|不用|不能|不准|不应|不需要|不再|不)(?:再|直接|自动|主动|自行|把.{0,20}?)?\s*(?:交给|转交|派给|发送|转发|发给|转给|指派|委派|派发|分派|分配|让|通知|路由|提交给|找|给|@)/u.test(message) ||
    /\b(?:do not|don['’]t|never|avoid|not to)\s+(?:(?:automatically|directly|ever)\s+)?(?:send|route|delegate|assign|forward|hand|ask|tell|notify|dispatch|contact)\b|\bnot (?:for|to)\s/i.test(message);
}
