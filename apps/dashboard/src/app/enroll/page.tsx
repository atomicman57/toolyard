import { PasskeyButton } from "../../components/passkey-button";
import { requireOwner } from "../../lib/gateway";
export default async function Enroll() {
  await requireOwner();
  return (
    <section className="welcome">
      <p className="eyebrow">OWNER ACCESS</p>
      <h1>Add a passkey</h1>
      <p>
        Keep your recovery token and vault keys backed up separately. Replacing
        the recovery credential requires re-enrollment.
      </p>
      <PasskeyButton mode="registration" />
    </section>
  );
}
