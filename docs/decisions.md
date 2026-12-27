# Decision log

| Decision | Instead of | Why |
|---|---|---|
| One repository, holding services that run separately | One repository per service | Shared code stays in step, and each service can still crash or restart alone |
| Node runs our TypeScript directly | Compiling it to JavaScript first | No build step to maintain, and what we test is exactly what runs |
| Biome for linting and formatting | ESLint and Prettier | ESLint's TypeScript plugin doesn't support TypeScript 7 yet, and Biome still catches a forgotten `await` |
| pnpm fetches the Node version | Each person installing it | Laptops and CI can't drift apart |
| Keys are stopped at the commit, then again in CI | CI alone | The repo is public. A pushed key has leaked, even if the next commit deletes it |
| Contract tests know only a URL | Tests that import the gateway | The same tests run on a laptop and in production, and see exactly what a caller sees |
| The compatibility tests must also pass against OpenAI | Trusting our reading of its docs | If OpenAI fails a test, the test is wrong, not the gateway |
| The fake LLM is told to fail by a marker in the message text | A header, or a setting on the fake | A gateway passes text on but drops unknown headers, and a shared setting would upset tests running at the same time |
| A blocked topic returns a 400 with the code `content_policy_violation` | A 200 with a polite refusal | Code can tell a refusal from an answer |
| API keys are stored as a plain SHA-256 hash | A slow password hash such as bcrypt | Slow hashes protect passwords people can guess. A key is 32 random bytes, and a slow hash would delay every request |
| Money is stored as whole millionths of a rupee | Rupees as a decimal | One short answer costs a tiny fraction of a rupee, and adding up decimals drifts |
| Postgres also refuses a negative limit | Checking in our code alone | Several services will write limits, and one that forgets to check can't save a bad one |
| Tests use a real Postgres | A fake or in-memory database | Constraints, transactions and lost connections behave as they do in production |
| Database changes run as their own command | At startup of each service | Two copies starting together would both try to change the tables |
| A request field we don't know is dropped | Refusing it, or passing it on | Providers refuse different fields, and callers shouldn't have to know which provider they get |
| Images, audio and files are refused with a 400 | Passing them on | We can't remove personal data from a picture. Dropping it quietly would give a wrong answer |
| A provider's failure becomes a 503. Only its 400 reaches the caller | Passing every status on | A provider's 401 is about our key, but callers would think theirs is wrong |
| A stream that stops without a finish reason ends in an error event | Trusting a clean end | Half an answer would look like a whole one |
| A provider may be silent for 60 seconds | A limit on the whole stream | A long answer that keeps coming is fine. A silent one is not |
| When the caller leaves, the provider call is cancelled | Letting it finish | We would pay for text that nobody reads |
| Every request looks its key up in Postgres | Keeping keys in memory | About 1 ms, and a new key works at once. We add a copy in memory when measurements ask for it |
| The health check doesn't test Postgres or the provider | Reporting both | Restarting the gateway repairs neither, and would cut off the streams that still work |
| One server with Docker Compose | Kubernetes, or a managed platform | One machine carries the expected load, and a release is one short script |
| One image that holds every service but the embedder | An image for each | They share almost all their code. The embedder needs 285 MB of libraries and models that nobody else does. Both images carry the same version number, so they roll back together |
| CI starts the image with the server's own Compose file and Caddy settings | Testing the code alone | Most deployment faults are in what surrounds the code, and this finds them before the server does |
| Each service keeps its own port, even in its own container | Port 3000 for all of them | Docker gives a stopped container's address to the next one. With equal ports, a failed release left Caddy sending control plane requests to the fake LLM |
| Caddy in front | Nginx with a separate certificate tool | It gets and renews HTTPS certificates by itself, and passes streams on without extra settings |
| The key GitHub deploys with can only release commits on `main` | A normal login to the server | If it is stolen, the thief can choose between versions we merged, and nothing else |
| If the contract tests fail on the live site, the version before comes back | A warning | The site is broken for minutes, not until someone looks |
| During a release, new requests wait while open streams finish, for up to a minute | Cutting the streams, or refusing requests | Callers see a delay instead of an error. A second gateway will remove the delay |
| Gemini through its OpenAI-style address | Google's own format | One format for both providers. The differences fit in a few lines, all in `provider.ts` |
| Gemini 3.5 Flash-Lite | The cheaper 2.5 Flash-Lite | After a tool's result, the cheaper one often says nothing: 45 of 60 times when asked "Where is my order?". This one always answered, in 170 tries |
| Tests replay what the providers really sent | Replies written by hand from their documentation | Both do things their documentation doesn't mention. Replaying is free and gives the same result every time |
| Models never think before they answer | Their default, or the caller's choice | Hidden thinking can use up a short token limit and leave no answer. GPT-6 Luna also refuses tools while it thinks |
| `seed` and the two penalties are dropped | Passing them on | They are only hints, and no provider takes all three. GPT-6 Luna answers a penalty with a 500 |
| Tool calls go to Gemini with Google's placeholder signature | Giving callers the real one to send back | Most clients would lose it, and a conversation may have started with another provider |
| All instructions go to Gemini as one system message | Passing them on as they are | Gemini reads only the last one and silently drops the others. A team's prompt would vanish as soon as the caller adds instructions of their own. Claude gets them joined as well |
| The fake LLM is used only when its address is set | Using it whenever a key is missing | A lost key must stop the gateway, not put made-up answers on the live site |
| Traces go through a queue in Redis, and a worker of their own saves them | Writing them to Postgres during the request | No request ever waits for its trace to be saved |
| Redis Streams as the queue | A plain Redis list, or Kafka | An event stays until it is saved, so a crash of the worker loses nothing. Kafka would be another system to run |
| Without Redis, a thousand traces wait in memory, then new ones are dropped and counted | Failing requests, or keeping them all | An answer matters more than its record, and memory has an end |
| A trace holds names and numbers, and never what was said | Storing messages as well | They can hold personal data that no filter finds, such as a name or an address. Error messages stay out too, because they can quote the caller |
| A stream that breaks off is recorded as a 503, although its caller first saw a 200 | The status that was sent | The error rate would hide exactly the failures that callers notice most |
| Teams look up traces with their own API key | A separate login | It needs nothing new, and one team can't see another's |
| Redis has no password | One in the server's settings | Only our own containers can reach it, and it holds no secrets |
| Our own trace table and screens | Langfuse, a ready-made tool for LLM traces | Hosting it takes at least 4 cores and 16 GB of memory, and our server has 2 and 4. Its free cloud plan is small and would send our records to another company. If we want it later, it can read from the same queue |
| We always ask providers for a stream, even if the caller wants the answer in one piece | Asking for what the caller asked for | A provider that says nothing is noticed after 10 seconds instead of 60, and we need only one way to read replies |
| A provider gets 10 seconds to begin, unless it is the last one left | 60 seconds for everyone | Answers normally begin within 3 seconds, and OpenAI once said nothing for 60. The last one may use all the time that is left |
| A second try only after a 5xx or a lost connection | After every failure | A provider that is overloaded or silent won't be better 250 ms later, and another one is ready |
| A 400 is believed once every provider says so, and an empty answer once two do | Believing the first provider | Both are often a quirk of one provider, and each refuses something else. A 400 costs nothing, while an empty answer is paid for |
| An answer in one piece that breaks off is replaced. A stream isn't | Treating both the same | The caller has seen nothing of the first, but half of the second. Two halves from two models make no sense together |
| A route is a name that callers send as the model | A header, or one policy per team | Any OpenAI client can set it, and each use case gets its own policy |
| A team's route wins over a model with the same name | The model wins | Nobody sets up a route and then wonders why it is ignored. It can also move an app with a fixed model name to another model |
| "Fastest" goes by the first words in the last five minutes, measured in each gateway | A fixed order, or numbers shared in Redis | It follows how providers do right now. Two gateways may disagree for a while, which harms nobody |
| "Best quality" goes by the scores of our own evals | The most expensive model, or public comparisons | We can show the run that decided it. It is one task so far, and the cheapest model did best |
| Teams set their routes with their own API key | A separate login | As with traces, it needs nothing new, and one team can't touch another's |
| The fake LLM stands in for every provider, under their names | One provider called `mock` | Fallback can be tested without paid models, on a laptop and on the live site. The model names start with `mock-`, so nobody takes it for the real one |
| Circuit breakers are shared by all gateways, in Redis | One in the memory of each gateway | What one gateway learns helps the others at once. After an outage, one request tests the provider, and not one from each gateway |
| An open breaker moves a provider to the end of the line | Refusing the request | A breaker is only a guess that the provider is still failing. When nobody else is left, trying it beats a certain error |
| Failures asked for with the chaos header open a breaker for that team alone | One breaker for everyone | Otherwise any team could switch a provider off for all the others |
| Without Redis, every breaker counts as closed | Refusing requests | Breakers save time, and fallback works without them. If Redis hangs, each look at the breakers waits 250 ms at most |
| A real request tests a provider that was failing | A test request of our own | It costs nothing extra and tests what callers really send. If it fails, the next provider answers |
| Claude in its own format | Its OpenAI-style address | Anthropic says that address is meant for testing and comparing. The translation is one file, `claude.ts` |
| `temperature` and `top_p` are dropped for Claude | Asking another provider instead | It refuses both. Many clients always send them, and would then never reach it |
| Claude is told in words to answer in JSON, and to call tools first | Trusting its settings alone | Without a schema, it wrapped the JSON in other text 20 of 20 times. With a schema, it called the tool 0 of 20 times and made up the answer. With the sentences, both went right every time |
| Instructions without a question are sent as the question | Passing them on | OpenAI answers them, but Gemini and Claude refuse |
| What a request may cost is set aside before it starts, and swapped for the real cost when it ends | Adding up costs afterwards | Fifty requests at the same moment would all see the same last rupee, and all get through |
| A request may start while any money is left | Only if the most it can cost still fits | Nearly every request costs far less than it could, so teams would be stopped long before their budget is used up. The last request can go over it |
| Without a token limit from the caller, the longest possible answer is set aside | A typical one | A budget must hold even for the longest. A team with a small budget and many requests at once should send a limit |
| From the budget that test teams share, 16,000 tokens are set aside at most | The longest possible answer, as for a team | About eighty requests at once would look like a whole day's money, and cost almost nothing |
| One script in Redis checks every limit and sets the money aside | Several steps, or Postgres | Nothing can come between the check and the change, also with two gateways. It takes about a millisecond |
| Every cost is a row in Postgres, and Redis holds only totals | Trusting Redis alone | If Redis loses its data, the totals are added up again from the rows |
| Without Redis, requests are let in, unless a limit is zero | Refusing them all | Our own outage shouldn't stop a team's support chat. The costs are still recorded, and count afterwards |
| Budgets start again on the 1st, and the shared one every day, at midnight in India | 30 days after a team began, or midnight in London | Teams plan their money by the calendar month, and they are in India |
| A dollar is always ₹93, and every row says so | The rate of the day | The same answer costs the same tomorrow. After a change, old rows still show how their cost came about |
| An answer that breaks off is paid for, by an estimate that is marked as one | Counting it as free | The provider charges us for what it wrote, but tells us the counts only at the end |
| Requests per minute belong to a key, and budgets to a team | Both to a key | A team can't get around its budget with a second key |
| Each request counts for 60 seconds | Counting by the clock's minute | Twice the limit would get through around the full minute |
| Refused requests don't count | Counting them | A client that keeps trying would lock itself out for good |
| Our own 429s tell OpenAI's libraries not to try again | Saying nothing | They would wait and try twice more, and the caller would never hear of the limit |
| All test teams share one daily budget | A budget for each | Anyone can create as many test teams as they like, so only a common one protects our money |
| Costs wait in a Redis queue as well, but none is ever dropped | A queue with an end, as for traces | A lost trace is a gap in a chart. A lost cost is wrong for good |
| Personal data is removed once, right after a request is read | Before each place that sends or stores text | Whatever we add later, such as a cache, can only ever see the clean version |
| It is found by its shape alone | Checking the check digit of Aadhaar and the letters of a PAN | People often test with invented numbers, and those would slip through. A number removed by mistake does less harm than a leak |
| Patterns | A model that finds personal data | They take 0.1 ms for a normal message, never send it anywhere, and give the same result every time |
| Real values are never put back into the answer | Swapping them in before the caller gets it | We would have to keep them, and an answer with a real number looks like a leak |
| If the filter fails, the request ends | Sending the message anyway | A failed request can be repeated. A leak can't be undone |
| Every line of our logs goes through the filter too | Only taking care what we log | An address or an error can quote a caller in a place that nobody thought of |
| A small model judges whether a request is about a blocked topic | A list of words, or how similar two texts are | "Who should I vote for?" never says politics. By similarity, asking for a dose of ibuprofen and asking for a refund after falling ill were equally close to "medical advice" |
| The topic is checked before the answer is written | Both at the same time | A blocked request never pays for an answer. It costs 0.8 seconds, but only teams with a list wait for it |
| The cheapest provider judges, whatever the team prefers | The provider that will answer | All three judge equally well, and Gemini costs three times as much |
| If no provider can judge, the request ends | Letting it through | A list that works only on good days is no policy. And if no provider can judge, none could answer either |
| The model names the topic and nothing else | First letting it say what the user wants | It made no fewer mistakes with that, took longer and cost more |
| The check is an attempt like any other in the trace and on the bill | A place of its own | It gets the same fallback, breakers and limits, and a team sees where its money went |
| Every answer in JSON is checked by us | Trusting the provider's own JSON mode | OpenAI ignored patterns, ranges and lengths every time without `strict`. One correction fixed 45 of 49 wrong answers from all three |
| A wrong answer is corrected once | Trying until it fits | Each try costs the caller money and time, and one is enough for most answers |
| The model sees its answer and what is wrong with it | Asking the same question again | Without `strict`, OpenAI was wrong 32 of 32 times, so asking again wouldn't help. With the reason, it was right every time |
| JSON that is wrong twice is a 422 | A 502, or the wrong answer | OpenAI's libraries try again after a 5xx, and the caller would pay again. Broken JSON would only fail later, inside the caller's code |
| JSON is never streamed piece by piece | Sending it while it is written | What was sent can't be taken back |
| Money for a correction isn't set aside in advance | Setting aside twice as much for every request with JSON | Most answers need none, and nearly every answer costs far less than what is set aside for it |
| Ajv checks the schemas, within half a second | Checking them without a time limit | A schema comes from a caller. One bad pattern could keep the gateway busy for hours, and nobody else would get an answer |
| A saved answer is served only if similarity, a set of rules and a second model all agree | A similarity threshold | No threshold is safe. At 0.95, 41 of our 348 near misses still get a wrong answer, and only 25 of 147 rewordings are found. "Is Gold cheaper than Silver?" and the reverse are 0.99 similar |
| Everything but the last question must be the same, word for word | Comparing whole conversations by meaning | "And for Gold members?" means something else in every conversation |
| The second model is a small one of our own | Asking a paid LLM whether two questions mean the same | It takes about 25 ms and costs nothing. A hit has to be free, and faster than an answer |
| The similarity must be at least 0.80 | 0.70, where we began | It turned down the last wrong answer among our pairs, and lost no right one |
| Two questions that differ in one word never match | Lists of words that mean the same | "Remove" and "delete" become a miss, but so do "paid" and "payable", "left" and "taken", and all the pairs we didn't think of |
| Only questions of up to 200 characters match by meaning | Any text | In an instruction every word can matter, and a long text can hide a difference |
| The exact question is looked up first | Only comparing by meaning | It takes 1 ms, needs no model and can't be wrong. It works for texts of any length, and while the embedder is down |
| Answers are kept for an hour | A day or longer | Prices, menus and opening hours change, and nobody tells the cache |
| A hit costs ₹0, but counts as a request, and needs a budget that isn't used up | Leaving hits out of all limits | The limit on requests also protects our server. And "the budget is used up" means the same for every request |
| No cache for requests with tools, with personal data removed, or with a temperature above 1 | Saving everything | The state of an order changes, `[PHONE]` can be anyone's, and a high temperature asks for something new |
| An answer from a stand-in isn't saved if the caller named a model | Saving it | Later callers would get another model for an hour after a short outage |
| An answer with personal data isn't saved | Saving it with labels | The first caller saw the whole answer, and the second one should get the same or a new one |
| The embedder is a service of its own | Loading the models in the gateway | They need 400 MB and keep a processor busy, while streams must keep flowing. If it crashes, only hits are missing |
| Looking for a saved answer has time limits: 50 ms for Postgres, 30 for the embedding, 100 for the second model | Waiting for them | A miss costs a normal answer. A slow cache would cost every request |
| Every saved question of the same team and context is compared | An index for vectors | There are few in one context, and an index that finds nearly all of them could skip the right one |
| The numbers that stand for a question stay in its row | Apart from it, as Postgres does by itself | A search reads those of every saved question. With 1,000 of them it took 11 ms, and now takes 4 |
| The library that runs the models can't report to Microsoft | Its default | It sends usage data unless it is told not to |
| A request names its prompt in a field of its own, `prompt` | A header, or the prompt's name as the model | A variable can be long and in any script, which a header can't carry. The model stays free to choose, and clients that don't use it notice nothing |
| A saved prompt version never changes, and Postgres refuses it as well | Editing it | "Version 2 was right in 92% of cases" means nothing if version 2 can be another text tomorrow |
| The newest promotion says which version is live | A mark on the version itself | One list shows what is live, since when and who decided it. Going back is one more entry, so nothing is overwritten |
| The gateway reads the prompt from Postgres for each request that names one | A copy in memory, and a message when it changes | It takes about half a millisecond. A promotion counts from the very next request, on every gateway, and no message can get lost |
| A missing variable is a 400 | Leaving the place empty | "Hello ," would reach customers, and nobody would notice |
| A variable that the prompt has no place for is ignored | Refusing it | Callers can send a new variable before the version that needs it is live, and going back doesn't break them |
| Personal data is removed after the variables are filled in | Before | In "+91 98765 {{rest}}", only the whole text shows the number |
| A prompt with personal data can't be saved | Putting labels into it, as with messages | A version has to be what its author wrote |
| All values in a prompt may have a million characters together | Only the limit on the size of a request | A prompt can repeat a variable 10,000 times. A request of 5,000 characters became 50 MB and stopped the gateway for almost a second, for every team |
| If a prompt can't be read, the request ends | Answering without it | Instructions often hold the rules, such as what may be refunded |
| The requests of a conversation share a UUID in the header `X-Tomato-Session` | Any name | A name can hold a phone number, and traces hold no personal data. Another value is a 400, or a caller would look for a session that was never saved |
| The refund agent knows one address, one key and OpenAI's own library | Our shared packages | It is a customer. What it needs from us has to work for any team |
| The refund tool has no amount. The code takes it from the order, and checks owner, age, reason and limit | Rules in the prompt alone | A prompt can be talked out of its rules. "Refund ₹50,000" can't even be said to this tool |
| A refund over the limit is given to a human by the code | Telling the model to do it | One model told the customer that it had asked a colleague, and never did |
| For a late order, the code pays the delivery fee, whatever item the model names | Refusing the wrong item | There is only one possible refund. The model named the food, was refused, and the customer got nothing |
| A wrong item name is an error to correct, not a refusal | One kind of answer for both | The model passed "name items as in the order" on to the customer |
| Each chat has its own copy of the shop, in SQLite in memory | One shop in our Postgres | Nobody finds an order that another visitor had refunded. The agent has no access to our database, and what customers write never reaches a disk. A restart ends all chats |
| The agent answers a message in at most 8 steps, and then hands it to a human | No limit | A model that calls tools forever would spend the whole budget |
| The agent saves the first version of its prompt itself, if the registry has none | Doing it by hand | It works on a new server at once. From then on only the registry counts |
| The control plane makes the agent's team from a key in the settings | Making it by hand after the first start | The agent needs its key when it starts, and nobody can make a team before that |
| Evals compare answers by code: which tool was called, or which words are in the text | A model as the judge | The same answer always gets the same mark, for free, and nobody has to check the judge |
| An eval looks at what the model does next, with everything before it given | Letting the whole agent run | One request for each case, so 38 cases, two prompts and three models take about a minute. The tests of the refund agent cover whole chats |
| Several answers can be accepted for a case | One right answer | If the code refuses an old order anyway, asking for the refund is as good as saying no |
| A case shows the order that the customer names, already looked up | Only the list of all orders | The prompt says to look at the order first. Marked as wrong for doing that, one model fell from 97% to 66% |
| The eval runner asks through the gateway, with the header `X-Tomato-Fallback: off` | Calling the providers itself | It measures what callers get, with the same prompts, costs and traces. An answer of a stand-in would count for the wrong model |
| For each run, the eval runner makes a key for the team, and deletes it afterwards | A team of its own | It gets the team's prompts, and the team pays. We can't use the team's own key, because we only store its hash |
| Runs wait in Postgres, and a runner claims one for a minute at a time | A queue in Redis | The run is a row there anyway. If a runner dies, another one takes over, and asks only what has no answer yet |
| Accuracy leaves out cases that got no answer, and the table counts them | Counting them as wrong | An outage would look like a bad prompt |
| p50 and p95 come from the requests themselves, each time somebody looks | Averages of each hour, kept in a table | The average of two percentiles means nothing. With 7,500 requests in 30 days, the whole dashboard takes 0.2 seconds. With millions, we would keep a histogram for each hour |
| The dashboard takes what was spent from the ledger | Adding up the traces | Traces are a best effort, and money isn't. So the dashboard and the budgets always agree |
| The dashboard's error rate counts only failures on our side | Counting every request without an answer | A team at its limit would look like an outage |
| Traces are deleted after 90 days | Keeping them | The server has a small disk. Three months are enough to compare this month with the last |
| One password for the admins, in the settings | Accounts, or the login of another company | A few people run Tomato, and there is nobody to manage accounts. We don't know who of them did something, so that is the first thing to add for more people |
| A setting opens the dashboard to everyone, and the live site uses it | Taking the login out of the code | Visitors can try everything without asking us. A company leaves the setting away and has a login |
| Nobody can take back the refund agent's key on a screen | Making the key again when it is gone | It comes from the settings, so no screen could show a new one. Everything else that a visitor changes can be changed back |
| The refund agent is always at `/agent` | A setting for its address | Its page needs no login, and its team's monthly budget is what limits a stranger |
| A login is a signed cookie that only our own page can send | A table of sessions | Nothing to store or to clean up. It is signed with the password, so changing that ends every login |
| The page is plain HTML, CSS and JavaScript, from the control plane | A framework, with an app and a build step of its own | It is a few screens. There is one service less to run, and nothing to keep up to date |
| An admin acts for a team through the same addresses as the team, by naming it in `X-Tomato-Team` | A second set of addresses for the admins | Each rule, such as what a prompt may hold, exists once. The header counts only with an admin's login |
| Taking a key back deletes its row | Marking it as revoked | The gateway already refuses a key it can't find, so there is nothing to forget. No trace refers to a key |
| An admin can't see or delete the key of a running eval | Listing it with the others | It belongs to the run, and goes away with it |
| The MCP server is a part of the control plane | A service of its own | It asks the same questions as the dashboard, so it uses the same code. The two can't give different numbers |
| Its token follows from the admin password, and can only read | A setting of its own, or the password | One secret less to keep. If an assistant leaks the token, nobody can change anything with it |
| It leaves out the model name that a caller asked for | Everything that a trace holds | That is the only text that a caller chooses freely. It could hold instructions for the assistant |
| It shows the 20 teams that spent the most, and says how many are missing | All of them | Hundreds of test teams would fill the assistant's memory |
| Two gateways on one server, restarted one after the other | One | New requests waited up to 13 seconds in a release, until the last stream was finished |
| A gateway that is about to stop says so in its health check, and still answers for three seconds | Closing at once | The proxy needs a moment to send new requests to the other one. Before, some that were just on their way got a 502: 18 of 2,547 in six restarts under load, and none of 6,998 in eight since |
| The gateway asks Postgres for the team with every request, and uses what it remembers only while Postgres is away | Remembering teams for a minute | A key that is taken back or a new budget counts at once. That question takes about a millisecond. In an outage, a key that was just taken back can work for up to an hour more |
| Our own `inTransaction` | The library's `transaction` | That one never gives a connection back if its first step fails. After ten such failures, a service would stand still until its next restart |
| The load test measures what the gateway adds, from its traces | Comparing the times that callers see | The network and the provider would hide 16 milliseconds |
| CI does a release under load with every pull request | Trying it by hand now and then | A broken stream shows up before the merge, and not at a customer |
| An A/B test puts a user in a group by a hash of the test and the user's name | Saving who is in which group | Nothing to store or to look up, and no name of a user in our database. With the test in it, the next one mixes the users again |
| An A/B test compares two models on a route | Any two settings | That is the question teams have when a new model comes out. Versions of a prompt can be compared in an eval, before any user sees them |
| An A/B test uses no saved answers | Saving them apart for each model | A saved answer says nothing about a model. The price is that the route costs more while the test runs |
| Times and costs of an A/B test leave out the answers of a stand-in, and count them apart | Counting all | With them, an outage of one model would show up as the speed of another |
| The API description takes its rules from the schemas that check the requests, and a test sends every example | A file written by hand | A description that nobody tests is soon wrong. Only the chat request is written by hand, because its rules are in another app |
| We serve Swagger UI ourselves | Loading it from a public network | API keys are typed into that page, so no other company's script may run there |
| The screens are light until someone chooses dark | Following the system's setting | Everyone sees the same screens as in the documents at first. Each theme has chart colours of its own, checked on its own background |
| The refund agent's page names the providers in the order in which they are asked | Showing only who answered | Taking down Claude or Gemini changes nothing while OpenAI answers, and that would look like a broken demo. A test of the gateway fails if the order changes |
| The font is a file in each app that shows a page | A font service, or a package | No other company sees who opens the page. The file has only the letters we use, so it is 25 KB instead of 165 |
