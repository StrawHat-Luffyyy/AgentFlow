import { useEffect } from "react";
import { Route, Routes, useLocation } from "react-router";
import { SiteBar } from "./components/SiteBar.js";
import { SiteFooter } from "./components/SiteFooter.js";
import { Docs } from "./pages/Docs.js";
import { Evidence } from "./pages/Evidence.js";
import { Landing } from "./pages/Landing.js";
import { NotFound } from "./pages/NotFound.js";

const TITLES: Record<string, string> = {
  "/": "AgentFlow",
  "/evidence": "Evidence ledger · AgentFlow",
  "/docs": "Docs · AgentFlow",
};

export function App() {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    document.title = TITLES[pathname] ?? "Not found · AgentFlow";
    if (!hash) window.scrollTo(0, 0);
  }, [pathname, hash]);

  return (
    <>
      <SiteBar />
      <main id="main">
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/evidence" element={<Evidence />} />
          <Route path="/docs" element={<Docs />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <SiteFooter />
    </>
  );
}
