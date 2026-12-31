// Writes the Unraid templates: one per app, bridge network, only port and data
// folder (the database is asked for in the browser). Into unraid/ here and, if
// given, into the template repository github.com/Spidobot/unraid-templates:
//   node scripts/unraid.mjs [template repository folder]
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const targets = [path.join(root, "unraid"), process.argv[2]].filter(Boolean);

const APPS = [
  {
    name: "tickvana",
    title: "Tickvana",
    port: 8081,
    about:
      "Tickvana: projects, tickets, boards, service desk with customer portal, SQL queries and dashboards.",
  },
  {
    name: "nuvenna",
    title: "Nuvenna",
    port: 8082,
    about:
      "Nuvenna: team wiki with real-time editing, versions, comments, templates, ticket and query blocks.",
  },
];

const config = (c) =>
  `  <Config Name="${c.name}" Target="${c.target}" Default="${c.value}" Mode="${c.mode}" Description="${c.desc}" Type="${c.type}" Display="always" Required="true" Mask="false">${c.value}</Config>`;

const template = (a) => `<?xml version="1.0"?>
<Container version="2">
  <Name>${a.title}</Name>
  <Repository>ghcr.io/spidobot/${a.name}:latest</Repository>
  <Registry>https://github.com/Spidobot/${a.title}/pkgs/container/${a.name}</Registry>
  <Network>bridge</Network>
  <Shell>sh</Shell>
  <Privileged>false</Privileged>
  <Support>https://github.com/Spidobot/${a.title}/issues</Support>
  <Project>https://github.com/Spidobot/${a.title}</Project>
  <Overview>${a.about} Opens at http://SERVER-IP:${a.port}/${a.name}/ . The first visit asks for the database; everything else is set in the app under Administration.</Overview>
  <Category>Productivity: Tools:</Category>
  <WebUI>http://[IP]:[PORT:3000]/${a.name}/</WebUI>
  <TemplateURL>https://raw.githubusercontent.com/Spidobot/unraid-templates/main/${a.name}.xml</TemplateURL>
  <Icon>https://raw.githubusercontent.com/Spidobot/${a.title}/main/apps/${a.name}/web/public/icon-512.png</Icon>
  <ExtraParams>--add-host=host.docker.internal:host-gateway</ExtraParams>
  <Requires>A PostgreSQL or MariaDB database, for example from Community Applications. Tickvana and Nuvenna share one database.</Requires>
${config({ name: "Web port", target: "3000", value: a.port, mode: "tcp", type: "Port", desc: `Open http://SERVER-IP:${a.port}/${a.name}/` })}
${config({ name: "Data", target: "/data", value: `/mnt/user/appdata/${a.name}`, mode: "rw", type: "Path", desc: "Attachments and the database connection." })}
</Container>
`;

for (const dir of targets) {
  fs.mkdirSync(dir, { recursive: true });
  for (const a of APPS)
    fs.writeFileSync(path.join(dir, `${a.name}.xml`), template(a));
}
console.log(`written to ${targets.join(", ")}`);
