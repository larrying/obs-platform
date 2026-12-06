// 统一 API 错误：页面只需要判断 status 与展示 message，不必再解析各家响应体。

export class ApiError extends Error {
  /** HTTP 状态码；0 表示请求没拿到响应（超时/连接被切断）。 */
  readonly status: number;
  /** 后端错误体里的可读原因（已去掉状态码前缀，可直接进 ErrorState）。 */
  override readonly message: string;
  /** 原始响应体（解析失败的 JSON 或截断后的文本），排查时用。 */
  readonly detail: unknown;

  constructor(status: number, message: string, detail?: unknown) {
    super(message);
    this.message = message;
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }

  /** 4xx：请求本身不对（参数、权限、404），重试没有意义。 */
  get isClientError(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

/**
 * 跨 realm / 跨打包副本时 instanceof 会失效，这里同时认 name+status 的鸭子类型。
 */
export function isApiError(err: unknown): err is ApiError {
  if (err instanceof ApiError) return true;
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { name?: unknown; status?: unknown; message?: unknown };
  return e.name === 'ApiError' && typeof e.status === 'number' && typeof e.message === 'string';
}
