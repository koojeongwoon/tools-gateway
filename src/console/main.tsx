import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { Theme } from "@astryxdesign/core/theme";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { createRoot } from "react-dom/client";
import { gatewayTheme } from "./theme/gateway.js";
import Gateway from "./Gateway";

createRoot(document.getElementById("gateway")!).render(
  <InternationalizationProvider locale="ko-KR">
    <Theme theme={gatewayTheme}>
      <Gateway />
    </Theme>
  </InternationalizationProvider>,
);
