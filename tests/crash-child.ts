// Runs one refund and kills itself, without any cleanup, at the point given.
import { Db } from "../src/db.ts";
import { execute, recover } from "../src/execute.ts";
import { FakeProvider } from "../src/provider.ts";

const [dir, id, point] = process.argv.slice(2);
const db = new Db(`${dir}/shop.db`), provider = new FakeProvider(`${dir}/provider.db`);
if (point === "race") console.log(await execute(db, provider, Number(id)));
else if (point === "recover") await recover(db, provider);
else await execute(db, provider, Number(id), { at: (p) => { if (p === point) process.kill(process.pid, "SIGKILL"); } });
