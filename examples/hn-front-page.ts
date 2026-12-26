// Top stories on Hacker News with the JavaScript library. `patchrome run hn-front-page.ts` needs no install.
// `node hn-front-page.ts` works after `npm i patchrome` in your project, or from a checkout after `npm run build`.
import { CommandError, connect } from "patchrome";

const browser = connect({ session: `hn-ts-${process.pid}` });
try {
  await browser.open("https://news.ycombinator.com/");
  const stories = await browser.extract({
    rows: "tr.athing",
    fields: { rank: ".rank", title: ".titleline > a", url: { selector: ".titleline > a", attr: "href" } },
    limit: 10,
  });
  for (const story of stories) console.log(story.rank, story.title, story.url);
} catch (err) {
  if (err instanceof CommandError) console.error(`patchrome ${err.code}: ${err.message}`);
  throw err;
} finally {
  await browser.run("session", "close");
  browser.close();
}
