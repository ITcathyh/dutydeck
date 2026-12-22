/** The command the host runs: `docs-cli.mjs <operation> <json>`, with DOCS_URL and DOCS_TOKEN in its environment. */
const [operation, text] = process.argv.slice(2);
const { table, record, data } = JSON.parse(text);
const records = `/tables/${table}/records`;
const [method, path] = {
  read: ['GET', records], create: ['POST', records], update: ['PATCH', `${records}/${record}`], delete: ['DELETE', `${records}/${record}`], schema: ['PATCH', `/tables/${table}`]
}[operation];
const response = await fetch(`${process.env.DOCS_URL}${path}`, {
  method, headers: { authorization: `Bearer ${process.env.DOCS_TOKEN}`, 'content-type': 'application/json' }, ...(data ? { body: JSON.stringify(data) } : {})
});
console.log(await response.text());
if (!response.ok) { console.error(`Docs system answered ${response.status}`); process.exitCode = 1; }
