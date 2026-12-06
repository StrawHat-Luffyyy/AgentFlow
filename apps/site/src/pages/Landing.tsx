import { CallsLedger } from "../components/CallsLedger.js";
import { Claims } from "../components/Claims.js";
import { Clauses } from "../components/Clauses.js";
import { CrashReplay } from "../components/CrashReplay.js";
import { Hero } from "../components/Hero.js";
import { RoutingSlip } from "../components/RoutingSlip.js";

export function Landing() {
  return (
    <>
      <Hero />
      <RoutingSlip />
      <Clauses />
      <CrashReplay />
      <CallsLedger />
      <Claims />
    </>
  );
}
