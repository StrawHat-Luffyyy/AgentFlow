import { Route, Routes } from "react-router";
import { SiteBar } from "./components/SiteBar.js";
import { Landing } from "./pages/Landing.js";
import { NotFound } from "./pages/NotFound.js";
import { Pending } from "./pages/Pending.js";

export function App() {
  return (
    <>
      <SiteBar />
      <main id="main">
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/evidence" element={<Pending title="Evidence ledger" />} />
          <Route path="/docs" element={<Pending title="Getting started" />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  );
}
