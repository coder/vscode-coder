import type { ReactNode } from "react";

interface StatePanelProps {
	className?: string;
	icon?: ReactNode;
	title?: string;
	description?: string;
	action?: ReactNode;
}

export function StatePanel({
	className,
	icon,
	title,
	description,
	action,
}: StatePanelProps): React.JSX.Element {
	return (
		<div className={["centered-state", className].filter(Boolean).join(" ")}>
			{icon}
			{title ? <p className="centered-state-title">{title}</p> : null}
			{description ? (
				<p className="centered-state-description">{description}</p>
			) : null}
			{action}
		</div>
	);
}
