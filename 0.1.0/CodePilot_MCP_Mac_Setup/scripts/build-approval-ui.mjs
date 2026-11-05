import { readFile, writeFile } from "node:fs/promises";

const base = new URL("../", import.meta.url);
const [template, bundle, changeTemplate, changeBundle] = await Promise.all([
  readFile(new URL("project-approval.html", base), "utf8"),
  readFile(new URL("dist/project-approval-ui.js", base), "utf8"),
  readFile(new URL("change-approval.html", base), "utf8"),
  readFile(new URL("dist/change-approval-ui.js", base), "utf8"),
]);
// A replacement callback preserves JavaScript containing $&, $`, and $'.
const html = template.replace("<!-- CODEPILOT_APP_BUNDLE -->", () => `<script>${bundle}</script>`);
await writeFile(new URL("dist/project-approval.html", base), html);
const changeHtml = changeTemplate.replace("<!-- CODEPILOT_APP_BUNDLE -->", () => `<script>${changeBundle}</script>`);
await writeFile(new URL("dist/change-approval.html", base), changeHtml);

const postmanTemplate = await readFile(new URL("postman-approval.html", base), "utf8");
const postmanBundle = await readFile(new URL("dist/postman-approval-ui.js", base), "utf8");
await writeFile(new URL("dist/postman-approval.html", base), postmanTemplate.replace("<!-- CODEPILOT_APP_BUNDLE -->", () => `<script>${postmanBundle}</script>`));

const gitTemplate=await readFile(new URL("git-approval.html",base),"utf8");
const gitBundle=await readFile(new URL("dist/git-approval-ui.js",base),"utf8");
await writeFile(new URL("dist/git-approval.html",base),gitTemplate.replace("<!-- CODEPILOT_APP_BUNDLE -->",()=>`<script>${gitBundle}</script>`));
