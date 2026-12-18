// Same trimming as MicrosandboxSandboxProvider, plus URL parsing for host case.
function gatewayKey(url: string): string {
  return new URL(url).href.replace(/\/+$/, '');
}

/** Whether two gateway URLs name the same gateway (trailing slashes and host case ignored). */
export function isSameGatewayUrl({ left, right }: { left: string; right: string }): boolean {
  return gatewayKey(left) === gatewayKey(right);
}
