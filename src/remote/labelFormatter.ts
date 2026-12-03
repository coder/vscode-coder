/**
 * VS Code labels with the longest matching authority glob, and Cursor's Remote-SSH
 * registers `<authority>*`, so SSH windows get a longer brace glob. Nested (dev
 * container) windows keep the exact authority so their labels don't change.
 */
export function labelFormatterAuthority(remoteAuthority: string): string {
	if (!remoteAuthority.startsWith("ssh-remote+")) {
		return remoteAuthority;
	}
	return `{${remoteAuthority.replace(/[[\]*?]/g, "[$&]")}}`;
}
