# Question_Generator_AI - Step 1: JSON file checker

MERN app that sends uploaded JSON files (max 10) to a local Qwen 2.5 7B model through Ollama and shows a review of each file.

## Requirements
- Node.js 18+
- Ollama installed with `qwen2.5:7b` pulled (already done)
- MongoDB is optional. Without it the app still works; results just aren't saved.

## Run it
First time only (and again after updating), install the packages in both folders:

```
cd server
npm install
cd ../client
npm install
```

Then only the website needs a terminal:

```
cd client
npm run dev
```

Open http://localhost:5173 and click **Start server & model** (top right). It starts the API and loads the model into memory. The same button becomes **Stop server & model**, which stops the API and unloads the model (like `ollama stop`), freeing RAM and GPU memory.

The Ollama app itself must be running (it normally starts with Windows). It uses almost no memory while no model is loaded.

## Choosing the model
At the top of the page, pick **Local (Ollama)** or **Gemini API**. The choice applies to both tabs and is remembered.

- **Local** - runs on this computer. Nothing leaves your PC.
- **Gemini API** - paste your key (get one at https://aistudio.google.com/apikey), choose a model (default `gemini-3.8-flash`) and click **Test key**. Your files and the students' answers are sent to Google. On the free tier Google may use them to improve its products.
  - The key is only kept in the browser if you tick *Remember the key*. For your own computer you can instead put `GEMINI_API_KEY=...` in `server/.env`.
  - With Gemini selected the header button only starts/stops the API server. There is no model to load into memory.

## Bundling
In the **Answer checker** tab, *Bundle all files into one request* sends every file together.
- With Gemini, every answer from every file is marked in **one** API request (large bundles are split automatically at 100 answers).
- With the local model, all files go up in one upload but are still marked one question at a time.

In the **Paper generator** tab, Gemini writes the whole paper (up to 25 questions) in one request. Questions that fail the checks are sent back once or twice for repair.

## The two tabs
**Paper generator** - upload study material (.docx, .pdf, .md, .txt, .json, code files), choose total marks, question types, marks per question, difficulty mix and extra guidance, then copy or download the paper as JSON. Each question can be regenerated or removed.

**Answer checker** - upload JSON files with student answers and the model gives marks and feedback for each (see the sample panel on that tab).

## Notes
- Make sure the Ollama app is running (system tray). `ollama ps` shows loaded models.
- Settings live in `server/.env` (model name, Ollama URL, Mongo URI).
- Files are checked one after another, because a 7B model on one PC handles one request at a time best.
- Large files: only the first ~12,000 characters go to the model; the card says so when that happens.
