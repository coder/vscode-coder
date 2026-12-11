import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { ErrorBoundary } from "./ErrorBoundary";

/** Renders a panel's app into the webview's `#root` element with React Query and an error boundary. */
export function renderWebviewApp(app: ReactNode): void {
	const root = document.getElementById("root");
	if (!root) {
		throw new Error(
			"Failed to find root element. The webview HTML must contain an element with id='root'.",
		);
	}

	createRoot(root).render(
		<StrictMode>
			<QueryClientProvider client={new QueryClient()}>
				<ErrorBoundary>{app}</ErrorBoundary>
			</QueryClientProvider>
		</StrictMode>,
	);
}
