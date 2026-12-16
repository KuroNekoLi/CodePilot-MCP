# Original content on-demand MVP

ChatGPT and Muse send only title, A1/A2 level and a stable request ID. The
authorized Linux worker invokes Vertex Gemini 3.8 Flash with Google Search
grounding, then existing Gemini TTS, ASR alignment, bilingual subtitles, Learning
Kit, native validator and publisher. No prewritten client draft is accepted.

Production prerequisites (owner-managed): the existing original worker and
requester authorizations; Vertex ADC and access to both configured model endpoints;
Python google-auth and requests, existing audio and learning tooling; Coordinator
COORDINATOR_ORIGINAL_TEXT_RESERVE_CENTS set to an owner-approved positive TWD
cent allocation per text request (default disabled). Keep existing projection and
publication safeguards. The allocation is a conservative monthly budget deduction,
not measured provider usage or a guarantee against higher provider charges.
The text grant is durable and one-shot; an uncertain or invalid result holds the
job for review, never blindly resubmits it. Existing TTS budget remains intact.

The provider self-review is not independent editorial verification. Facts require
matching returned grounding supports, with source URIs from provider metadata.
Retrieval dates are recorded as such rather than inventing publication dates.
Unsupported claims, malformed drafts, mismatched alignment or unresolvable ELP
categories must hold publication. Live Vertex model, grounding response and
production ELP category compatibility must be verified in the real VPS acceptance.
No scheduler or management UI is included.

Local tests do not establish production readiness. Do not deploy without completing
authorized ADC handoff and the normal release/acceptance gates.


## Original forced alignment candidate

Original Worker uses Montreal Forced Aligner 3.3.7 (align_one, JSON), the
reviewed TTS script and the immutable normalized media; BBC/YouTube ASR is
unchanged. Install the pinned MFA CPU environment and matching English acoustic
model and pronunciation dictionary before activation. Set ORIGINAL_MFA_PATH,
ORIGINAL_MFA_ACOUSTIC_MODEL, ORIGINAL_MFA_DICTIONARY and the corresponding
ORIGINAL_MFA_ACOUSTIC_SHA256 / ORIGINAL_MFA_DICTIONARY_SHA256. Model files must
be immutable, locally readable absolute paths. No automatic download.
The candidate rejects missing words, unknown tokens, mismatched word order,
overlapping or implausible timestamps, unresolved numbers and excessive gaps.
The evidence is labeled structural-only, not independent acoustic validation.
Keep original production disabled until real two-speaker TTS acceptance
(including omission and mispronunciation cases), resource checks and deployment
are complete. These checks cannot establish the transcript was spoken verbatim.
