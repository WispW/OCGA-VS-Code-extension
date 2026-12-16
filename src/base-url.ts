export type BaseUrlValidation =
  | { readonly ok: true; readonly normalized: string }
  | { readonly ok: false; readonly error: string };

export function validateAndNormalizeBaseUrl(input: string): BaseUrlValidation {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: '请输入 OCGA 服务地址，例如 http://host:8787' };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: '地址格式无效，请输入完整的 http:// 或 https:// 地址' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http:// 或 https:// 地址' };
  }
  if (url.username || url.password) {
    return { ok: false, error: '地址中不能包含用户名或密码' };
  }
  if (url.search || url.hash) {
    return { ok: false, error: '地址中不能包含查询参数或片段' };
  }

  let pathname = url.pathname.replace(/\/+$/, '');
  const suffixes = [
    /\/v1\/chat\/completions$/i,
    /\/v1\/responses$/i,
    /\/v1\/models$/i,
    /\/chat\/completions$/i,
    /\/responses$/i,
    /\/models$/i,
    /\/v1$/i,
  ];
  for (const suffix of suffixes) {
    if (suffix.test(pathname)) {
      pathname = pathname.replace(suffix, '').replace(/\/+$/, '');
      break;
    }
  }

  return { ok: true, normalized: `${url.protocol}//${url.host}${pathname}` };
}
