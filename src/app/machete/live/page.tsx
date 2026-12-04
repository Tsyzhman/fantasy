// @spec spec://modules/machete/FEAT-011-sports-live#view
import { MacheteShell } from "@/components/machete/MacheteShell";
import { requireCurrentUser } from "@/lib/auth";
import { SportsLivePanel } from "./sports-live-panel";

export default async function SportsLivePage() {
  const user = await requireCurrentUser();
  return <MacheteShell compact section="Live"><SportsLivePanel key={user.id} /></MacheteShell>;
}
