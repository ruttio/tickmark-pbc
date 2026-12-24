// The documents wanted for one request item, as a numbered list in its own box.
// Used by BOTH the client row and the firm drawer; the parent passes the words.
import React, { useState } from "react";
import { Icon } from "./icons.jsx";
import "./docRequest.css";

// folded: start as a one-line toggle (the client has already sent this item).
export function DocRequest({ docs = [], scope = "", heading, showLabel, hideLabel, folded = false }) {
  // Status turns "submitted" on the FIRST file, so a row that was open stays
  // open while the client is still sending the rest.
  const [open, setOpen] = useState(!folded);
  if (!docs.length) return null;
  const box = (
    <div className="dq-box">
      <div className="dq-head">
        <b>{heading}</b>
        {scope && <span>{scope}</span>}
      </div>
      <ol className="dq-list">
        {docs.map((d, i) => <li key={i}>{d}</li>)}
      </ol>
    </div>
  );
  if (!folded) return box;
  return (
    <>
      <button type="button" className="dq-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="doc" size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
        {open ? hideLabel : showLabel} {open ? "▲" : "▼"}
      </button>
      {open && box}
    </>
  );
}
