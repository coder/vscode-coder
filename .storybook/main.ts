import babel from "@rolldown/plugin-babel";
import { defineMain } from "@storybook/react-vite/node";
import { reactCompilerPreset } from "@vitejs/plugin-react";
import { mergeConfig } from "vite";

export default defineMain({
	stories: ["../packages/*/src/**/*.stories.@(ts|tsx)"],
	addons: [
		"@storybook/addon-a11y",
		"@storybook/addon-docs",
		"storybook-addon-pseudo-states",
	],
	framework: {
		name: "@storybook/react-vite",
		options: {},
	},
	viteFinal(baseConfig) {
		return mergeConfig(baseConfig, {
			assetsInclude: ["**/*.ttf", "**/*.woff", "**/*.woff2"],
			// Compile with the React Compiler, matching production webview builds
			plugins: [babel({ presets: [reactCompilerPreset()] })],
		});
	},
});
