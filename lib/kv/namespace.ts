/** Keep production keys stable and isolate previews that share its database. */
export function kvNamespace(): string {
	const namespace = (
		process.env.PAT_STORE_NAMESPACE?.trim() || "zinnia"
	).toLowerCase();
	return process.env.VERCEL_ENV === "preview"
		? `${namespace}:preview`
		: namespace;
}
