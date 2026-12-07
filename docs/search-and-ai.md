# Search and AI

This reference describes search, semantic search and AI tagging in Postroom, and the model providers that they use. Keyword search works with no model. The AI features are optional.

![Search dialog with mail and event results for the word review](screenshots/search-light.png)

## Contract

### Search

Open search with `Ctrl+K`, `Cmd+K` or `/`. Search covers mail, contacts and calendar events.

| Mode     | How it matches                                          | Needs a model |
| -------- | ------------------------------------------------------- | ------------- |
| Keyword  | Each word must match the start of a word in the message | No            |
| Semantic | By meaning, with vector similarity                      | Yes           |
| Hybrid   | Merges the keyword results and the semantic results     | Yes           |

- The search dialog uses **Hybrid** as its default. The API and the MCP tool `mail_search` use `keyword`.
- Keyword search ignores accents. It ranks a match in the subject highest, then sender, recipients and body.
- Semantic and hybrid search rank 200 messages at most.
- If the semantic index is not available, hybrid search returns keyword results with a warning.
- Search works during an import. A warning shows when the index is incomplete.
- With more than one mail account, a filter limits search to one account.
- Postroom does not search the content of attachments.

### Model providers

Each user selects where models run. AI tagging and semantic search each select a provider and a model.

| Provider     | Endpoint                                     | Cost tracking              |
| ------------ | -------------------------------------------- | -------------------------- |
| Local Ollama | An Ollama server that the operator permits   | Always zero                |
| AI provider  | One OpenAI-compatible endpoint for each user | From the provider response |

To connect an OpenAI-compatible endpoint:

1. Open **Settings → AI provider**.
2. Select a provider: Requesty, Requesty EU, OpenRouter, OpenAI, or a different compatible endpoint.
3. Enter the API key.
4. Select **Connect**. Postroom reads the model list to test the key.

- Postroom stores the API key in encrypted form. The interface shows only the last four characters.
- The operator controls the permitted endpoints. See [Configuration](configuration.md#ai-endpoints).
- A remote endpoint must use HTTPS.
- With local Ollama, Postroom rejects cloud models and remote models.

### Semantic search

Configure it in **Settings → Semantic search**.

- **Generate embeddings in the background** turns the feature on or off.
- Turning on background embeddings queues the parts that still need vectors.
- Postroom splits each message into parts of 1,400 characters and creates one vector for each part.
- Junk mail gets no parts and no vectors. This covers mail in a Junk folder or its subfolders, and mail with a junk flag. Junk uses the same rule as AI tagging.
- After each mail sync, Postroom removes the parts and vectors of mail that became junk. It indexes mail that left junk again, 200 messages for each sync.
- Keyword search still finds junk mail.
- **Vector dimensions**, **Batch size** and **Parallel requests** control the model requests.
- **Retrieval instructions** set a prefix for search queries and a prefix for documents.
- Postroom tests the model before it saves the settings.

A change of provider, model, dimensions or prefixes needs a rebuild. A rebuild deletes all vectors and creates them again. Keyword search stays available during a rebuild.

Postroom stores vectors with pgvector. Fewer than 5,000 candidate messages get an exact search. A larger set gets an approximate index search, then an exact rank of the best candidates.

### AI tagging

AI tagging suggests [tags](mail.md#tags-and-bundles) for new mail. Configure it in **Settings → AI tagging**.

**Tagging** holds the switches for how tags are applied. They save when you change them. **Model** holds where the model runs and which model it is. Select **Test model** to check a choice, then **Save model**.

- The model sees the tag names, the tag descriptions and the message text. It does not see attachments.
- Postroom removes hidden padding and tracking parameters from the text before it sends the text.
- **Message text** sets the maximum number of characters for each message.
- A suggestion waits in **Needs review** until you accept or dismiss it.
- With **Automatically apply matching tags** on, Postroom applies a tag when the model score reaches **Minimum model score**.
- Your own decisions always have priority. AI tagging does not apply a tag that you removed.
- AI tagging skips junk mail.
- New mail is queued automatically. For older mail, use **Queue archive batch** with 25, 100 or 250 messages.
- New Inbox arrivals start AI tagging promptly and go before the archive queue.
- Mail lists, counts and notifications wait for tagging and eligible arrival highlights for up to 30 seconds. The message shows the tags applied so far when the wait ends.
- A change of tags, model or settings cancels queued work for the old settings.

AI tagging has two engines:

| Engine   | How it works                                                         | Models                               |
| -------- | -------------------------------------------------------------------- | ------------------------------------ |
| Decision | Asks one yes-or-no question for each tag. Keeps the best three tags. | Decision models, such as Clef or Jev |
| Chat     | Asks for a structured JSON answer with three tags at most            | Chat models                          |

**Learn from your tagging, per sender** uses your own decisions. After you tag a sender the same way several times, Postroom applies that tag with no model request. A tag that you often remove for a sender is blocked for that sender.

### AI highlights

In **Settings → AI tagging → Inbox highlights**, turn on **Use a separate Chat model**. Choose a model with structured output and select **Save highlights**. The extraction model uses the same provider or local Ollama host as the tagging model. Turning off AI tagging hides AI highlights as soon as the list refreshes.

- With **Decision**, Postroom applies the tagging decision before it asks the extraction model for highlights. With the separate model off, Decision uses local sources for highlights.
- With **Chat**, a qualifying arrival can use the tagging model for tags and highlights in one request. This works with the separate model on or off.
- For already-tagged mail and catch-up, Postroom uses the separate model when enabled. Otherwise, it uses the tagging model if the engine is Chat.
- A separate extraction uses one small request per eligible Inbox message. If extraction is slow or needs a retry, the highlight can appear after the message.

Postroom sends short text snippets with evidence IDs to your selected endpoint. These can contain purchase details such as product names, prices, dates and places. The extractor skips junk, security messages, sensitive mail, marketing lists without a transaction, and mail with complete local facts.

The model selects evidence IDs. Postroom validates the selected values, dates and currency before it saves a highlight.

### Cost and pace

- Each model request is recorded with its purpose, model, tokens, cost and duration.
- **Activity** shows **AI spend · 30 days**. **Settings → AI provider** shows requests by model.
- Postroom keeps request records for 90 days.
- One AI tagging run makes three model requests at most. The scheduler checks for queued archive work once a minute.
- An inbox highlight run checks up to 25 messages and makes up to two model requests. Tagging and extraction share one model request at a time for each user.
- Postroom allows up to two highlight requests per minute and 25 per UTC day. Each request can generate up to 512 output tokens.
- The extraction request includes up to 1,200 bytes of evidence. Input tokens also include the schema, prompt and tag definitions for a combined request.
- Local extraction makes no model request. Remote extraction uses your chat provider's prices. Usage appears as **Inbox highlights**.
- Semantic indexing runs until its queue is empty.

### Local models with Ollama

`bun run ai:models` downloads the development models to a local Ollama server. It creates aliases with a 4,096-token context.

```sh
bun run ai:models postroom-d3:4k postroom-embedding:4k
```

- `postroom-d3:4k` is the default model for AI tagging.
- `postroom-embedding:4k` is the default model for semantic search.
- With no arguments, the command sets up five models.
- `OLLAMA_HOST` selects the Ollama server.

`bun run benchmark:ai` compares decision models on 18 synthetic messages. It writes `.data/benchmarks/classification.json`.

## Defaults

A new user gets these settings:

| Setting                             | Default                                                 |
| ----------------------------------- | ------------------------------------------------------- |
| Tags                                | Purchases, Finance, Travel, Newsletters, Personal, Work |
| AI tagging                          | On, with local Ollama                                   |
| AI tagging engine and model         | Decision, `postroom-d3:4k`                              |
| Separate extraction model           | Off                                                     |
| Automatically apply matching tags   | Off                                                     |
| Minimum model score                 | 90%                                                     |
| Message text                        | 6,000 characters                                        |
| Learn from your tagging, per sender | On, after 3 decisions                                   |
| Semantic search                     | On, with local Ollama                                   |
| Embedding model and dimensions      | `postroom-embedding:4k`, 1,024                          |
| Batch size and parallel requests    | 16 and 1                                                |

Both AI features point at `http://127.0.0.1:11434`. If you do not run Ollama, turn them off or select an AI provider. If you do neither, their work fails and shows in **Activity**.

## Failure modes

| Message or symptom                                                | Cause and action                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `This Ollama address is not approved for this Postroom instance.` | The operator must add the origin to `POSTROOM_OLLAMA_ORIGINS`.                    |
| `Semantic search is disabled`                                     | Turn on **Generate embeddings in the background**, or use keyword search.         |
| `Semantic index is incomplete`                                    | Indexing is in progress. Results cover the indexed part only.                     |
| `Set the classification engine to Decision`                       | The selected model is a decision model. Change the engine.                        |
| Failed items in **Activity → Queued work**                        | The model endpoint failed. Correct the settings, then select **Retry**.           |
| The settings page refuses to save new embedding settings          | The change needs a rebuild. Confirm the rebuild, then save.                       |
| A tag suggestion looks wrong                                      | Scores are model estimates. Dismiss the suggestion, and keep automatic apply off. |

## Source

- Search modes and ranking: [`server/lib/search.ts`](../server/lib/search.ts)
- Search dialog: [`app/components/ArchiveSearch.vue`](../app/components/ArchiveSearch.vue)
- Providers and cost tracking: [`server/lib/ai-provider.ts`](../server/lib/ai-provider.ts) and [`shared/ai-providers.ts`](../shared/ai-providers.ts)
- Embeddings: [`server/lib/embeddings.ts`](../server/lib/embeddings.ts) and [`server/lib/embedding-config.ts`](../server/lib/embedding-config.ts)
- AI tagging: [`server/lib/ai.ts`](../server/lib/ai.ts) and [`server/lib/sender-memory.ts`](../server/lib/sender-memory.ts)
- Junk exclusion: [`server/lib/mail-classification-scope.ts`](../server/lib/mail-classification-scope.ts)
- Defaults for a new user: [`server/lib/seed-account.ts`](../server/lib/seed-account.ts)
- Model setup: [`scripts/setup-ai-models.ts`](../scripts/setup-ai-models.ts)
