# Artifacts

An artifact is an HTML page an agent made and showed in its chat. It appears as a card with a preview and a title. Click the card to open the page next to the chat. On a phone it slides over the whole screen, and Back closes it.

![The card in a chat](docs/artifacts/card.png)

## What counts

An agent shows a page by writing `![Title](/path/to/page.html)` in its reply. It becomes an artifact when the file was written after the chat began, or when it already is one in another chat. Other pages that were already on the machine show in a plain frame, as before.

acobot keeps a copy of each artifact in `artifacts` next to its database (`~/.acobot/artifacts` by default) and serves that copy at `/api/artifacts/<id>` on its own address. The artifact opens from the chat for as long as the chat exists, also when the agent's file is gone and also for chats on a [paired machine](MACHINES.md). Deleting the chat deletes the copy.

When the agent stops working, acobot compares its file with the copy. If the file changed, the copy is replaced and the open page updates in place.

## Comment on elements

1. **With a mouse**, press the comment button in the panel and click an element. **On a touchscreen**, hold a finger on it for about half a second. Tapping and scrolling keep working as the page intends.
2. Write what should change and press Queue. The arrow in the box selects the element's parent instead.
3. Repeat. Open the count at the bottom to review, find or remove comments. They are saved on the server, so the same queue is on your phone and your computer.
4. Press Send. Every comment goes to the chat that made the artifact as one message, so the agent handles them in one turn. While the agent works you can keep adding comments, and send them once it is done.

![Commenting in the panel](docs/artifacts/desktop.png)

The comments that were sent go away once the page has changed. If the agent stops without changing it, for example to ask something, they stay and can be sent again.

<img src="docs/artifacts/phone.png" alt="Commenting on a phone" width="720">

## What the agent gets

```text
Comments on the artifact /home/me/tea.html. Edit that file to do what each one asks, all in this turn. Change nothing else. The quoted words show where the element is, with its own words in [brackets].

1. Change this to 7 minutes
   <td>2 to 3 minutes</td>
   in “Green [2 to 3 minutes]”

2. Change this title to “A proper cup of tea”
   <h1>How Tea Is Made</h1>
   in “[How Tea Is Made] Most tea comes from one plant, Came…”
```

Each comment has three parts:

- What you wrote.
- The start of the element's HTML, up to 200 characters.
- The words around it, up to about 150 characters. They come from the closest parent that says more than the element and that nothing else on the page repeats. This is what tells two identical table cells apart.

In the chat you see only what you wrote. If the agent's own file is gone, the path is that of acobot's copy.

### Why these parts

We compared seven ways to point at an element. An agent got six comments in one message and edited the page. We then opened the page in a browser and counted the changes that landed on the right element. "Changed page" means the page got a new section and a new first row in every list and table after the comments were written.

The test used 4 generated pages (one drawn by JavaScript), 48 commented elements, and 3 runs of each. Half of the elements were picked after the first round, mostly ones that look the same as their neighbours. The two ways marked * were dropped after the first round and ran on 24 elements.

| Way to point                    | Characters per comment | Sonnet, same page | Sonnet, changed page | Haiku, same page | Haiku, changed page |
| ------------------------------- | ---------------------: | ----------------: | -------------------: | ---------------: | ------------------: |
| CSS selector                    |                     46 |           144/144 |              129/144 |          130/144 |              99/144 |
| Selector, HTML *                |                     76 |             72/72 |                68/72 |            70/72 |               63/72 |
| Selector, HTML, words           |                    149 |           144/144 |              138/144 |          139/144 |             136/144 |
| HTML, words *                   |                     99 |             69/72 |                69/72 |            66/72 |               64/72 |
| **HTML, words with brackets**   |                    105 |       **144/144** |          **144/144** |      **142/144** |         **142/144** |
| Selector, HTML, words, brackets |                    155 |           144/144 |              140/144 |          143/144 |             139/144 |
| IDs the agent adds to the page  |                     36 |           144/144 |              144/144 |          143/144 |             144/144 |

- **Selectors hurt once the page changed.** `tr:nth-of-type(3)` then points at the row above, and agents trust it over the words.
- **IDs were not measurably more accurate**, and creating a page with IDs took 26% to 68% more output tokens (about 2,100 per page). They did make answering a batch about a third shorter (824 output tokens against 1,307 on a changed page with Sonnet), so they would only pay off after 4 or 5 batches on the same page.

## Safety

The page is untrusted. It runs in a sandboxed frame with an origin of its own and its network requests blocked, so it cannot read acobot or your chats. The panel's copy also gets a small script (`apps/server/assets/picker.js`) that reports which element is under the pointer. The outlines, the comment box and the queue are drawn by acobot outside that frame. What the page says about an element is cut to short single lines before it reaches the agent.
