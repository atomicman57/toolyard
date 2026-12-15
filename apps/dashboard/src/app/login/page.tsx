import { PasskeyButton } from "../../components/passkey-button";
export default function Login() {
  return (
    <section className="welcome">
      <p className="eyebrow">OWNER ACCESS</p>
      <h1>
        Your tools.
        <br />
        Your decision.
      </h1>
      <p>
        Sign in with a passkey to manage servers, permissions and pending
        actions.
      </p>
      <PasskeyButton mode="authentication" />
      <details>
        <summary>First time or recovering access?</summary>
        <p>Use the recovery token once, then enroll a passkey.</p>
        <form action="/sign-in" method="post">
          <input type="hidden" name="next" value="/enroll" />
          <label>
            Owner recovery token
            <input name="token" type="password" autoComplete="off" required />
          </label>
          <button type="submit">Continue to enrollment</button>
        </form>
      </details>
    </section>
  );
}
