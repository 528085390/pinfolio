/** 判断字符串是否为合法 http(s) URL（纯函数，供多个限界上下文共用，避免跨上下文引用） */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url)
}
