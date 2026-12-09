/** `deployment` bundles come from `coder support bundle`; `local_only` bundles hold only local VS Code diagnostics. */
export type SupportBundleKind = "deployment" | "local_only";

/** Why a bundle holds only local VS Code diagnostics. */
export type LocalOnlyReason =
	| "signed_out"
	| "workspace_fetch_error"
	| "workspace_lookup_error"
	| "deployment_error";

/** The kind of bundle saved and, for a local-only one, why. */
export type SavedSupportBundle =
	| { readonly kind: "deployment" }
	| { readonly kind: "local_only"; readonly reason: LocalOnlyReason };
