import { html } from "../template";
import { brambleGlyphDataUrl } from "./bramble-glyph-data";

export const cornerStyles = html`
		<style>
			:host {
				display: block;
			}
			.tp-card {
				background: linear-gradient(120deg, rgba(44, 44, 48, 0.9), rgba(14, 14, 16, 0.9));
				-webkit-backdrop-filter: saturate(180%) blur(20px);
				backdrop-filter: saturate(180%) blur(20px);
				border: 1px solid rgba(255, 255, 255, 0.08);
				border-radius: 14px;
				box-shadow:
					0 16px 48px rgba(0, 0, 0, 0.5),
					0 0 0 1px rgba(0, 0, 0, 0.3);
				font-family: system-ui, sans-serif;
				font-size: calc(13px * var(--tp-text-scale, 1));
				/* A long unbroken username wraps rather than running off the card. */
				overflow-wrap: anywhere;
				color: #fff;
				text-align: left;
				letter-spacing: normal;
				text-transform: none;
				font-style: normal;
				text-indent: 0;
				margin: 0;
				padding: 20px;
				box-sizing: border-box;
				/* Wider for larger text (--tp-text-scale, content/text-scale.ts), short of the window. */
				width: calc(360px * min(var(--tp-text-scale, 1), 1.6));
				max-width: calc(100vw - 24px);
			}
			/* Generic families only, buttons included: a page's own @font-face can claim any font name. */
			button {
				font-family: inherit;
			}
			.tp-head {
				display: flex;
				align-items: flex-start;
				justify-content: space-between;
				gap: 12px;
				margin-bottom: 18px;
			}
			.tp-head-main {
				display: flex;
				align-items: center;
				gap: 12px;
				min-width: 0;
			}
			.tp-icon {
				flex-shrink: 0;
				width: 38px;
				height: 38px;
				border-radius: 11px;
				background: rgba(255, 255, 255, 0.08);
				border: 1px solid rgba(255, 255, 255, 0.08);
				display: flex;
				align-items: center;
				justify-content: center;
				color: #fff;
			}
			.tp-glyph {
				width: 22px;
				height: 22px;
				background: currentColor;
				-webkit-mask: url(${[brambleGlyphDataUrl]}) center / contain no-repeat;
				mask: url(${[brambleGlyphDataUrl]}) center / contain no-repeat;
			}
			/* Vault text is generated content, which the page's find and selection don't reach. */
			[data-tp-text]::before {
				content: attr(data-tp-text);
			}
			.tp-choices {
				display: flex;
				flex-direction: column;
				gap: 8px;
				margin-bottom: 4px;
			}
			.tp-choice {
				display: flex;
				align-items: center;
				gap: 12px;
				width: 100%;
				padding: 10px 12px;
				background: rgba(255, 255, 255, 0.04);
				border: 1px solid rgba(255, 255, 255, 0.08);
				border-radius: 10px;
				color: inherit;
				font: inherit;
				text-align: left;
				cursor: pointer;
				transition:
					background 0.1s ease,
					border-color 0.1s ease,
					transform 0.05s ease;
			}
			.tp-choice:hover {
				background: rgba(255, 255, 255, 0.08);
				border-color: rgba(255, 255, 255, 0.2);
			}
			.tp-choice:active {
				transform: scale(0.99);
			}
			.tp-chevron {
				width: 18px;
				height: 18px;
				margin-left: auto;
				flex-shrink: 0;
				color: rgba(235, 235, 245, 0.7);
			}
			.tp-choice:hover .tp-chevron {
				color: rgba(235, 235, 245, 0.75);
			}
			.tp-avatar {
				flex-shrink: 0;
				width: 34px;
				height: 34px;
				border-radius: 50%;
				background: rgba(255, 255, 255, 0.1);
				border: 1px solid rgba(255, 255, 255, 0.1);
				display: flex;
				align-items: center;
				justify-content: center;
				font-size: calc(12px * var(--tp-text-scale, 1));
				font-weight: 600;
				letter-spacing: 0.3px;
				color: #fff;
			}
			.tp-choice-text {
				display: flex;
				flex-direction: column;
				min-width: 0;
			}
			.tp-choice-primary {
				font-size: calc(13px * var(--tp-text-scale, 1));
				font-weight: 500;
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
			}
			.tp-choice-sub {
				font-size: calc(12px * var(--tp-text-scale, 1));
				color: rgba(235, 235, 245, 0.7);
				margin-top: 1px;
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
			}
			.tp-title {
				font-weight: 600;
				font-size: calc(16px * var(--tp-text-scale, 1));
				line-height: 1.3;
			}
			.tp-host {
				color: rgba(235, 235, 245, 0.7);
				font-size: calc(12px * var(--tp-text-scale, 1));
				margin-top: 4px;
			}
			.tp-note {
				color: rgba(235, 235, 245, 0.75);
				font-size: calc(13px * var(--tp-text-scale, 1));
				line-height: 1.45;
				margin: 2px 0 6px;
			}
			.tp-close {
				background: transparent;
				border: 0;
				color: rgba(235, 235, 245, 0.7);
				cursor: pointer;
				font-size: calc(18px * var(--tp-text-scale, 1));
				line-height: 1;
				padding: 2px 6px;
				border-radius: 6px;
			}
			.tp-close:hover {
				background: rgba(255, 255, 255, 0.06);
				color: #fff;
			}
			.tp-row {
				display: flex;
				flex-direction: column;
				gap: 7px;
				margin-bottom: 14px;
			}
			.tp-label {
				font-size: calc(11px * var(--tp-text-scale, 1));
				color: rgba(235, 235, 245, 0.7);
				text-transform: uppercase;
				letter-spacing: 0.5px;
				font-weight: 500;
			}
			input.tp-input {
				background: rgba(255, 255, 255, 0.06);
				border: 1px solid rgba(255, 255, 255, 0.1);
				border-radius: 8px;
				color: #fff;
				padding: 10px 12px;
				font: inherit;
				font-size: calc(13px * var(--tp-text-scale, 1));
				outline: none;
				width: 100%;
				box-sizing: border-box;
			}
			input.tp-input:focus {
				border-color: rgba(255, 255, 255, 0.7);
			}
			iframe.tp-field {
				display: block;
				width: 100%;
				border: 0;
				margin: 0;
				padding: 0;
				background: transparent;
				color-scheme: light dark;
			}
			iframe.tp-field[hidden] {
				display: none;
			}
			.tp-password-wrap {
				position: relative;
			}
			.tp-password-toggle {
				position: absolute;
				right: 6px;
				top: 50%;
				transform: translateY(-50%);
				background: transparent;
				border: 0;
				color: rgba(235, 235, 245, 0.7);
				cursor: pointer;
				font-size: calc(11px * var(--tp-text-scale, 1));
				padding: 6px 8px;
				border-radius: 6px;
			}
			.tp-password-toggle:hover {
				background: rgba(255, 255, 255, 0.08);
				color: #fff;
			}
			.tp-candidates {
				display: flex;
				flex-direction: column;
				gap: 8px;
				margin-bottom: 16px;
			}
			.tp-candidate {
				display: flex;
				align-items: center;
				gap: 12px;
				padding: 12px 14px;
				background: rgba(255, 255, 255, 0.04);
				border: 1px solid rgba(255, 255, 255, 0.08);
				border-radius: 10px;
				cursor: pointer;
			}
			.tp-candidate:hover {
				background: rgba(255, 255, 255, 0.08);
			}
			.tp-candidate input[type="radio"] {
				accent-color: #fff;
			}
			/* Spans, not divs: Firefox runs a label's generated text together across divs. */
			.tp-candidate .tp-cand-name {
				display: block;
				font-weight: 600;
				font-size: calc(13px * var(--tp-text-scale, 1));
			}
			.tp-candidate .tp-cand-user {
				display: block;
				color: rgba(235, 235, 245, 0.7);
				font-size: calc(12px * var(--tp-text-scale, 1));
				margin-top: 2px;
			}
			.tp-actions {
				display: flex;
				gap: 10px;
				align-items: center;
				margin-top: 18px;
				position: relative;
			}
			button.tp-btn {
				background: transparent;
				color: #fff;
				border: 1px solid rgba(255, 255, 255, 0.14);
				border-radius: 8px;
				padding: 10px 16px;
				font: inherit;
				font-size: calc(13px * var(--tp-text-scale, 1));
				font-weight: 500;
				cursor: pointer;
				transition:
					background 0.1s ease,
					border-color 0.1s ease;
			}
			.tp-btn:hover {
				background: rgba(255, 255, 255, 0.06);
				border-color: rgba(255, 255, 255, 0.24);
			}
			button.tp-btn-primary {
				background: #fafafa;
				color: #18181b;
				border: 1px solid rgba(255, 255, 255, 0.2);
			}
			button.tp-btn-primary:hover {
				background: #e4e4e7;
				border-color: rgba(255, 255, 255, 0.3);
			}
			button.tp-btn-primary:disabled {
				opacity: 0.4;
				cursor: default;
				background: #fafafa;
			}
			.tp-overflow {
				margin-left: auto;
				background: transparent;
				border: 1px solid transparent;
				color: rgba(235, 235, 245, 0.7);
				cursor: pointer;
				font-size: calc(18px * var(--tp-text-scale, 1));
				padding: 6px 10px;
				border-radius: 8px;
				line-height: 1;
			}
			.tp-overflow:hover {
				background: rgba(255, 255, 255, 0.06);
				border-color: rgba(255, 255, 255, 0.14);
				color: #fff;
			}
			.tp-menu {
				position: absolute;
				right: 0;
				bottom: 52px;
				background: rgba(40, 40, 44, 0.98);
				border: 1px solid rgba(255, 255, 255, 0.1);
				border-radius: 10px;
				padding: 6px;
				box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
				z-index: 1;
				min-width: 160px;
			}
			.tp-menu button {
				background: transparent;
				color: #fff;
				border: 0;
				padding: 9px 12px;
				font: inherit;
				font-size: calc(13px * var(--tp-text-scale, 1));
				cursor: pointer;
				border-radius: 6px;
				width: 100%;
				text-align: left;
			}
			.tp-menu button:hover {
				background: rgba(255, 255, 255, 0.08);
			}
		</style>
	`;
