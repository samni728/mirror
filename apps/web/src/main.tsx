import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.js";
import Workbench from "./Workbench.js";
import ProjectBoard from "./ProjectBoard.js";
import "./styles.css";

const pathname = window.location.pathname;
const Screen = pathname === "/mirror/project-board" ? ProjectBoard : pathname === "/mirror/workbench" ? Workbench : App;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Screen />
  </React.StrictMode>,
);
