import { CallsLedger } from "../components/CallsLedger.js";
import { Claims } from "../components/Claims.js";
import { Clauses } from "../components/Clauses.js";
import { CrashReplay } from "../components/CrashReplay.js";
import { RoutingSlip } from "../components/RoutingSlip.js";
import { TrackingSlip } from "../components/TrackingSlip.js";

export function Landing() {
  return (
    <>
      <TrackingSlip />
      <div className="sheets">
        <RoutingSlip />
        <Clauses />
        <CrashReplay />
        <CallsLedger />
        <Claims />
      </div>
    </>
  );
}
