/** The answer, or null when it fails or takes longer than `limitMs`. */
export function answerWithin<T>(answer: Promise<T>, limitMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), limitMs); });
  return Promise.race([answer.catch(() => null), limit]).finally(() => clearTimeout(timer));
}
