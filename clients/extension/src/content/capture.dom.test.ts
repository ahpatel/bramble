/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFixture } from "../fixtures/load";

const safeSendMessage = vi.fn();
vi.mock("./lifecycle", () => ({
	safeSendMessage: (m: unknown) => safeSendMessage(m),
	onTeardown: () => {},
}));

const {
	maybeCommitCapture,
	noteGeneratedPassword,
	notePasswordEdit,
	noteUsernameEdit,
	onPasswordEnter,
	onSubmit,
	onSubmitControlClick,
	resetCaptureState,
} = await import("./capture");
const { invalidatePageFields } = await import("./field-model");

// jsdom has no layout, so isRendered() would treat every element as 0x0. Give
// them a box; visibility is then driven by display/visibility/opacity alone.
let rectSpy: ReturnType<typeof vi.spyOn>;

function captures(): Array<{ username: string; password: string; newLogin: boolean }> {
	return safeSendMessage.mock.calls
		.map((c) => c[0] as { type: string; payload: never })
		.filter((m) => m.type === "CORNER_PROMPT_CAPTURE")
		.map((m) => m.payload);
}

beforeEach(() => {
	rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
		width: 200,
		height: 24,
		top: 0,
		left: 0,
		right: 200,
		bottom: 24,
		x: 0,
		y: 0,
		toJSON: () => ({}),
	} as DOMRect);
	safeSendMessage.mockClear();
	resetCaptureState();
	invalidatePageFields();
});

afterEach(() => {
	rectSpy.mockRestore();
	resetCaptureState();
	vi.useRealTimers();
});

// skanetrafiken.se: a Vue SPA with no <form> at all and a `type="button"` login
// control, so neither the submit event nor the 1500ms vanishing-field fallback
// ever fires. See docs/field-detection.md for the captured fixture.
describe("formless SPA login (skanetrafiken fixture)", () => {
	let email: HTMLInputElement;
	let password: HTMLInputElement;
	let submitBtn: HTMLButtonElement;

	beforeEach(() => {
		loadFixture("skanetrafiken-login");
		email = document.getElementById("email") as HTMLInputElement;
		password = document.getElementById("password") as HTMLInputElement;
		// Four elements share id="submit" (the reset-password modals reuse it), so
		// getElementById would hand back a modal's button. Scope to the login form.
		submitBtn = document.querySelector(".st-login-form__actions button") as HTMLButtonElement;
		email.value = "resenar@example.se";
		password.value = "korrekt-häst";
		notePasswordEdit(password);
	});

	it("has no form and a non-submit login button", () => {
		expect(document.querySelectorAll("form")).toHaveLength(0);
		expect(submitBtn.type).toBe("button");
		expect(submitBtn.textContent).toMatch(/Logga in/);
	});

	it("captures once the login goes through and the form is torn down", () => {
		onSubmitControlClick(submitBtn);
		expect(captures()).toHaveLength(0);

		// The SPA swaps the login panel for the account view.
		password.remove();
		maybeCommitCapture();

		expect(captures()).toEqual([
			{ username: "resenar@example.se", password: "korrekt-häst", newLogin: false },
		]);
	});

	it("captures when the panel is hidden rather than removed", () => {
		onSubmitControlClick(submitBtn);
		password.style.display = "none";
		maybeCommitCapture();
		expect(captures()).toHaveLength(1);
	});

	it("does not capture a failed login, where the field stays on screen", () => {
		onSubmitControlClick(submitBtn);
		// Site re-renders with an error; the password field survives.
		maybeCommitCapture();
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});

	it("drops the attempt once the arm window expires", () => {
		vi.useFakeTimers();
		onSubmitControlClick(submitBtn);
		vi.advanceTimersByTime(11_000);
		password.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});

	it("commits without waiting on the MutationObserver", () => {
		vi.useFakeTimers();
		onSubmitControlClick(submitBtn);
		password.remove();
		// No maybeCommitCapture() call: the armed poll has to find it.
		vi.advanceTimersByTime(300);
		expect(captures()).toHaveLength(1);
	});

	it("emits only once even if the checkpoint runs again", () => {
		onSubmitControlClick(submitBtn);
		password.remove();
		maybeCommitCapture();
		maybeCommitCapture();
		expect(captures()).toHaveLength(1);
	});

	it("re-typing after a failure disarms the stale attempt", () => {
		vi.useFakeTimers();
		onSubmitControlClick(submitBtn);
		// Login failed; the user corrects the password.
		password.value = "rätt-lösenord";
		notePasswordEdit(password);
		vi.advanceTimersByTime(3000);
		password.remove();
		maybeCommitCapture();
		// The stale arm is gone and the 1500ms fallback has expired.
		expect(captures()).toHaveLength(0);
	});

	it("captures the corrected password when the retry succeeds", () => {
		onSubmitControlClick(submitBtn);
		password.value = "rätt-lösenord";
		notePasswordEdit(password);
		onSubmitControlClick(submitBtn);
		password.remove();
		maybeCommitCapture();
		expect(captures()).toEqual([
			{ username: "resenar@example.se", password: "rätt-lösenord", newLogin: false },
		]);
	});

	// These two sit inside the login panel and tear it down when activated, so an
	// arm on either would offer to save a password that was never submitted. Time
	// is advanced past the 1500ms fallback so only the armed path is under test.
	it("does not arm on the 'Visa lösenord' toggle", () => {
		vi.useFakeTimers();
		const toggle = document.getElementById("password-checkbox") as HTMLInputElement;
		onSubmitControlClick(toggle.closest('[role="checkbox"]') as Element);
		vi.advanceTimersByTime(3000);
		password.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});

	it("does not arm on the 'Glömt lösenord?' pseudo-button", () => {
		vi.useFakeTimers();
		const forgot = [...document.querySelectorAll('[role="button"]')].find((el) =>
			/Glömt lösenord/.test(el.textContent ?? ""),
		);
		expect(forgot).toBeTruthy();
		onSubmitControlClick(forgot as Element);
		vi.advanceTimersByTime(3000);
		password.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});

	it("does not capture a form the user abandoned without submitting", () => {
		vi.useFakeTimers();
		vi.advanceTimersByTime(3000);
		password.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});
});

// Etsy's shape: a first name between the email and the password. The login is the email.
it("saves the email, not the first name, from a signup that asks for both", () => {
	document.body.innerHTML = `
		<form>
			<input id="email" name="email" type="email" />
			<input id="first" name="first_name" type="text" />
			<input id="pass" name="password" type="password" autocomplete="new-password" />
			<button type="submit">Register</button>
		</form>`;
	(document.getElementById("email") as HTMLInputElement).value = "jordan@example.com";
	(document.getElementById("first") as HTMLInputElement).value = "Jordan";
	const pass = document.getElementById("pass") as HTMLInputElement;
	pass.value = "c0rrect-h0rse-battery";
	notePasswordEdit(pass);
	onSubmit();
	expect(captures()[0]?.username).toBe("jordan@example.com");
});

describe("existing submit paths still emit synchronously", () => {
	beforeEach(() => {
		document.body.innerHTML = `
			<form id="f">
				<input id="user" name="username" type="text" autocomplete="username" />
				<input id="pass" name="password" type="password" autocomplete="current-password" />
				<button type="submit">Sign in</button>
			</form>`;
		(document.getElementById("user") as HTMLInputElement).value = "jordanavery";
		const pass = document.getElementById("pass") as HTMLInputElement;
		pass.value = "hunter2";
		notePasswordEdit(pass);
	});

	it("emits on a native form submit, before any navigation", () => {
		onSubmit();
		expect(captures()).toEqual([{ username: "jordanavery", password: "hunter2", newLogin: false }]);
	});

	it("emits from the document-level submit listener", () => {
		document.getElementById("f")?.dispatchEvent(new Event("submit", { bubbles: true }));
		expect(captures()).toHaveLength(1);
	});

	it("emits on Enter inside the password field", () => {
		onPasswordEnter("Enter", document.getElementById("pass"));
		expect(captures()).toHaveLength(1);
	});

	it("ignores other keys", () => {
		onPasswordEnter("a", document.getElementById("pass"));
		expect(captures()).toHaveLength(0);
	});

	it("ignores Enter outside a password field", () => {
		onPasswordEnter("Enter", document.getElementById("user"));
		expect(captures()).toHaveLength(0);
	});

	it("arms on a real submit button too, without double-emitting", () => {
		const btn = document.querySelector("button") as HTMLButtonElement;
		onSubmitControlClick(btn);
		onSubmit();
		document.getElementById("pass")?.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(1);
	});
});

describe("a suggested password is captured again on submit", () => {
	let user: HTMLInputElement;
	let pass: HTMLInputElement;

	beforeEach(() => {
		document.body.innerHTML = `
			<form id="f">
				<input id="user" name="email" type="email" autocomplete="email" />
				<input id="pass" name="password" type="password" autocomplete="off" />
				<input id="confirm" name="confirm" type="password" autocomplete="off" />
				<button type="submit">Create account</button>
			</form>`;
		user = document.getElementById("user") as HTMLInputElement;
		pass = document.getElementById("pass") as HTMLInputElement;
		pass.value = "Sugg3sted-Pw";
		(document.getElementById("confirm") as HTMLInputElement).value = "Sugg3sted-Pw";
		noteGeneratedPassword("Sugg3sted-Pw", true);
		user.value = "me@example.com";
	});

	it("carries the username typed after the suggestion was taken", () => {
		onSubmit();
		expect(captures()).toEqual([
			{ username: "me@example.com", password: "Sugg3sted-Pw", newLogin: true, generated: true },
		]);
	});

	it("captures again when a rejected signup is resubmitted", () => {
		onSubmit();
		user.value = "other@example.com";
		noteUsernameEdit(user);
		onSubmit();
		expect(captures().map((c) => c.username)).toEqual(["me@example.com", "other@example.com"]);
	});

	it("does not ask again for a resubmit with the same username", () => {
		onSubmit();
		onSubmit();
		expect(captures()).toHaveLength(1);
	});

	it("sends once when Enter also submits the form", () => {
		onPasswordEnter("Enter", pass);
		onSubmit(document.getElementById("f"));
		expect(captures()).toHaveLength(1);
	});

	it("asks again for the same username after the suggestion is taken anew", () => {
		onSubmit();
		noteGeneratedPassword("Sugg3sted-Pw", true);
		onSubmit();
		expect(captures()).toHaveLength(2);
	});

	it("ignores another form on the page, before and after the signup", () => {
		document.body.insertAdjacentHTML("beforeend", `<form id="search"><input name="q" /></form>`);
		const search = document.getElementById("search") as HTMLFormElement;
		const submit = (form: HTMLElement) =>
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		submit(search);
		expect(captures()).toHaveLength(0);
		submit(document.getElementById("f") as HTMLElement);
		submit(search);
		expect(captures()).toHaveLength(1);
	});

	it("stays quiet once no field holds the suggestion", () => {
		document.body.innerHTML = `<form><input type="password" value="something-else" /></form>`;
		onSubmit();
		expect(captures()).toHaveLength(0);
	});

	it("gives way to a password the user types over it", () => {
		pass.value = "my-own-password";
		(document.getElementById("confirm") as HTMLInputElement).remove();
		notePasswordEdit(pass);
		onSubmit();
		expect(captures()).toHaveLength(1);
		expect(captures()[0]).not.toHaveProperty("generated");
		expect(captures()[0]?.password).toBe("my-own-password");
	});

	it("does not take a hidden mirror of the password as the form having gone", () => {
		document
			.getElementById("f")
			?.insertAdjacentHTML("afterbegin", `<input style="display:none" value="Sugg3sted-Pw" />`);
		onSubmitControlClick(document.querySelector("button"));
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});

	it("does not resend for a username only a script set", () => {
		onSubmit();
		user.value = "page@example.com";
		onSubmit();
		expect(captures()).toHaveLength(1);
	});

	it("does not resend when the page overwrites a typed username", () => {
		onSubmit();
		user.value = "typed@example.com";
		noteUsernameEdit(user);
		user.value = "page@example.com";
		onSubmit();
		expect(captures()).toHaveLength(1);
	});

	it("ignores a search button, a Cancel outside the form and Enter in another password box", () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<form id="search"><input name="q" /><button id="go">Search</button></form>
			<button id="cancel" type="button">Cancel</button><input id="other" type="password" />`,
		);
		onSubmitControlClick(document.getElementById("go"));
		onSubmitControlClick(document.getElementById("cancel"));
		onPasswordEnter("Enter", document.getElementById("other"));
		document.getElementById("f")?.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(0);
	});

	it("still captures from the signup's own button", () => {
		onSubmitControlClick(document.querySelector("#f button"));
		document.getElementById("f")?.remove();
		maybeCommitCapture();
		expect(captures()).toHaveLength(1);
	});

	it("accepts a submit of a form around a shadow-root field", () => {
		document.body.innerHTML = `<form id="f"><div id="host"></div></form>`;
		const root = (document.getElementById("host") as HTMLElement).attachShadow({ mode: "open" });
		root.innerHTML = `<input type="password" />`;
		(root.querySelector("input") as HTMLInputElement).value = "Sugg3sted-Pw";
		invalidatePageFields();
		onSubmit(document.getElementById("f"));
		expect(captures()).toHaveLength(1);
	});

	it("takes the username from the form holding the suggestion", () => {
		document.body.insertAdjacentHTML(
			"afterbegin",
			`<form><input type="email" autocomplete="username" value="signin@example.com" />
			<input type="password" autocomplete="current-password" /></form>`,
		);
		invalidatePageFields();
		onSubmit(document.getElementById("f"));
		expect(captures()[0]?.username).toBe("me@example.com");
	});

	it("keeps that pairing when the password is shown as text", () => {
		document.body.insertAdjacentHTML(
			"afterbegin",
			`<form><input type="email" autocomplete="username" value="signin@example.com" />
			<input type="password" autocomplete="current-password" /></form>`,
		);
		pass.type = "text";
		invalidatePageFields();
		onSubmit(document.getElementById("f"));
		expect(captures()[0]?.username).toBe("me@example.com");
	});

	it("finds an email field that comes after the password", () => {
		document.getElementById("f")?.append(user);
		onSubmit();
		expect(captures()[0]?.username).toBe("me@example.com");
	});
});
