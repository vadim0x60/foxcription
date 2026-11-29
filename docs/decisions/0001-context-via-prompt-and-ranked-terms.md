# Give the recogniser context as a prompt plus a short ranked term list

* Status: accepted
* Date: 2026-11-29

## Context and Problem Statement

Foxcription transcribes dictation into any text field in Firefox. General-purpose
speech recognisers miss names, jargon, and rare words, and those are exactly the
words a web page usually contains: the issue being replied to, the email thread,
the form's labels, the text already typed. How should page content and existing
field text reach the recogniser so that it picks the right words?

## Decision Drivers

* Works with hosted and local models without fine-tuning.
* Adds little latency: dictation should feel immediate.
* Does not change what the user said.
* Sends as little page content off the machine as needed.

## Considered Options

1. Prompt the recogniser with the text before the cursor plus a short list of rare
   page terms, ranked by rarity and closeness to the field.
2. Send the whole page text as the prompt.
3. Model-internal contextual biasing (bias encoders, trie-constrained decoding,
   keyword-spotting boosts).
4. A second pass in which an LLM corrects the transcript using page context
   (generative error correction).

## Decision Outcome

Chosen: option 1 by default, with option 4 available as an opt-in.

The extension ranks terms from the page (selection, field label, field text,
surrounding container, title and headings, then the whole page, with decreasing
weight), discards the 3,000 most common English words, and keeps 20. Whisper-style
models get `terms. text-before-cursor` as `prompt`, which they read as "the
transcript so far"; `gpt-transcribe` gets the terms in its `keywords` field and a
one-line description of the field and page in `prompt`. An optional chat model then
fixes misheard words using the same context, and any correction that changes more
than about a third of the words is discarded.

### Consequences

* Good: works with OpenAI, any OpenAI-compatible server, and the bundled local
  faster-whisper server, with no training.
* Good: in the end-to-end test (real Firefox, synthesised speech, Whisper small.en)
  rare terms spelled right rose from 6 of 36 without context to 27 of 36 with it
  over three runs, and mean WER fell from 0.34 to 0.14. No term was recognised
  less often with context. One earlier run showed the known risk of term lists:
  "Could Aoife" became "Bhriain", a surname from the page.
* Bad: Whisper's prompt is capped at about 224 tokens, so only a fraction of the
  page fits; ranking decides what helps.
* Bad: Whisper can echo its prompt on silence. The background script drops a
  transcript that is just a piece of the prompt.

## Pros and Cons of the Options

### Option 1: prompt plus ranked terms

* Good: prompting with preceding text and keyword lists is the standard zero-shot
  way to contextualise Whisper-style and LLM-based recognisers [1, 2, 3].
* Good: a short list avoids the distractor problem: speech LLMs get worse as more
  irrelevant terms are added [4].
* Bad: the ranking is heuristic; a term the page never shows cannot be helped.

### Option 2: whole page as prompt

* Bad: does not fit Whisper's prompt window, and long lists of distractors hurt
  accuracy [4].
* Bad: sends far more page content to the server.

### Option 3: model-internal biasing

* Good: strongest results on rare words in the literature, with up to 88% relative
  reduction in biased-word WER and little effect on other words [4, 5, 6].
* Bad: needs a modified decoder or a fine-tuned model, so it is unavailable through
  hosted APIs. The local server can adopt it later behind the same `keywords` field.

### Option 4: LLM correction pass

* Good: LLMs correct ASR output well when given context such as slides, earlier
  utterances, or retrieved documents [7, 8, 9].
* Bad: an extra round trip, and it can rewrite what was said; hence opt-in and the
  edit-distance guard.

## Links

1. Context-Aware Speech Recognition Using Prompts for Language Learners (2024).
2. Improving Rare-Word Recognition of Whisper in Zero-Shot Settings, SLT 2024.
   https://arxiv.org/abs/2502.11572
3. End-to-End Speech Recognition Contextualization with Large Language Models (2023).
4. How to Recognize New Words: A Comparison Between Context Biasing Methods and
   Speech LLMs (2026). https://arxiv.org/abs/2608.05759
5. WCTC-Biasing: Retraining-free Contextual Biasing ASR with Wildcard CTC-based
   Keyword Spotting (2025).
6. CTC-Assisted LLM-Based Contextual ASR (2024).
7. Generative Speech Recognition Error Correction With Large Language Models and
   Task-Activating Prompting (2023).
8. Contextual ASR with Retrieval Augmented Large Language Model, ICASSP 2025.
9. Do Slides Help? Multi-modal Context for Automatic Transcription of Conference
   Talks, EMNLP 2025. https://aclanthology.org/2025.emnlp-main.814
