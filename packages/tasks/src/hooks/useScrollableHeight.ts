import { useEffect, type RefObject } from "react";

/** Max share of the panel a section can claim via --section-flex-grow. */
const MAX_FLEX_RATIO = 0.5;

/**
 * Sets an explicit pixel height on a wrapper element inside a VscodeCollapsible
 * so it can scroll, and writes a --section-flex-grow CSS custom property on the
 * host for content-adaptive sizing.
 */
export function useScrollableHeight(
	hostRef: RefObject<HTMLElement | null>,
	scrollRef: RefObject<HTMLElement | null>,
): void {
	useEffect(() => {
		const host = hostRef.current;
		const scroll = scrollRef.current;
		if (!host || !scroll) {
			return;
		}

		const observer = new ResizeObserver(() => {
			if (!scroll.offsetParent) {
				scroll.style.height = "";
				return;
			}

			const hostRect = host.getBoundingClientRect();
			const scrollTop = scroll.getBoundingClientRect().top;
			const available = hostRect.bottom - scrollTop;
			scroll.style.height = available > 0 ? `${available}px` : "";

			const contentEl = scroll.firstElementChild as HTMLElement | null;
			const panel = host.parentElement;
			if (contentEl && panel && panel.clientHeight > 0) {
				const ratio = Math.min(
					(scrollTop - hostRect.top + contentEl.offsetHeight) /
						panel.clientHeight,
					MAX_FLEX_RATIO,
				);
				host.style.setProperty(
					"--section-flex-grow",
					(ratio / (1 - ratio)).toFixed(3),
				);
			}
		});

		// Observe content child so the layout recalculates when
		// the content is replaced (e.g. loading state -> form).
		function observeContent() {
			if (scroll?.firstElementChild) {
				observer.observe(scroll.firstElementChild);
			}
		}

		observer.observe(host);
		observer.observe(scroll);
		observeContent();

		const mutations = new MutationObserver(observeContent);
		mutations.observe(scroll, { childList: true });

		return () => {
			observer.disconnect();
			mutations.disconnect();
		};
	}, [hostRef, scrollRef]);
}
