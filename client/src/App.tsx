import { useEffect, useState } from "react";
import { Detail } from "./Detail";
import { Queue } from "./Queue";
import { Simulator } from "./Simulator";

function useReviewer() {
  const [name, setName] = useState(() => localStorage.getItem("reviewer") ?? "");
  useEffect(() => localStorage.setItem("reviewer", name), [name]);
  return [name, setName] as const;
}

function useSelectedId() {
  const read = () => {
    const m = /^#\/requests\/(\d+)/.exec(window.location.hash);
    return m ? Number(m[1]) : null;
  };
  const [id, setId] = useState<number | null>(read);
  useEffect(() => {
    const on = () => setId(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const select = (next: number | null) => {
    window.location.hash = next ? `/requests/${next}` : "";
  };
  return [id, select] as const;
}

export function App() {
  const [reviewer, setReviewer] = useReviewer();
  const [selected, select] = useSelectedId();
  const [tab, setTab] = useState<"review" | "simulate">("review");

  return (
    <div className="app">
      <header className="topbar">
        <h1>Support Ops Console</h1>
        <nav>
          <button className={tab === "review" ? "tab active" : "tab"} onClick={() => setTab("review")}>
            Review queue
          </button>
          <button className={tab === "simulate" ? "tab active" : "tab"} onClick={() => setTab("simulate")}>
            Customer simulator
          </button>
        </nav>
        <label className="reviewer">
          Reviewer
          <input
            value={reviewer}
            placeholder="your name"
            maxLength={60}
            onChange={(e) => setReviewer(e.target.value)}
          />
        </label>
      </header>
      {tab === "review" ? (
        <main className="split">
          <Queue selected={selected} onSelect={select} />
          {selected ? (
            <Detail key={selected} id={selected} reviewer={reviewer.trim()} />
          ) : (
            <section className="detail empty">Select a request from the queue.</section>
          )}
        </main>
      ) : (
        <Simulator
          onOpen={(id) => {
            setTab("review");
            select(id);
          }}
        />
      )}
    </div>
  );
}
