defmodule Roki.AI.Explain do
  @moduledoc """
  A line of foreign-language dialogue explained for a learner, the same way every time — for the
  manga reader's Japanese layer and the study player's subtitles.

  An LLM through OpenRouter (the key is PhoenixKit's "openrouter" integration, stored encrypted;
  never sent to a browser) answers in one fixed JSON shape (OpenRouter structured output, strict
  schema, temperature 0):

    * `translation` — natural, in the target language
    * `literal` — word for word, so the structure shows
    * `phrases` — the line cut into meaningful chunks, in order: `text`, `reading` (hiragana for
      Japanese, else ""), `gloss`
    * `idioms` — set phrases and idioms: `phrase`, `meaning`
    * `grammar` — patterns used: `pattern`, `meaning`
    * `tone` — register / politeness / slang / dialect, a few words
    * `note` — what the line leaves unsaid (a dropped subject, a pun, a cultural point), or ""

  The answer is kept (`Roki.Kept`, kind `ai_explain`, for good) by a hash of the model, the
  prompt's version, the languages, the line and the lines before it, so a line is asked once and
  is then the same answer for everyone. Only asking costs: a per-account and a site-wide budget
  (`Roki.RateLimit`) guard it.
  """
  require Logger

  @version 2
  @model "anthropic/claude-haiku-5.5"
  @endpoint "https://openrouter.ai/api/v1/chat/completions"
  @langs %{
    "ja" => "Japanese",
    "en" => "English",
    "ru" => "Russian",
    "ko" => "Korean",
    "zh" => "Chinese",
    "fr" => "French",
    "de" => "German",
    "es" => "Spanish",
    "it" => "Italian",
    "pt" => "Portuguese",
    "et" => "Estonian"
  }

  def model, do: Application.get_env(:roki, :ai_model, @model)

  @doc """
  `explain(text, from: "ja", to: "en", context: [lines before], after: [lines after], title: "…",
  kind: "manga" | "subtitle", word: "…", user: uuid)` → `{:ok, map, :kept | :asked}` | `{:error, reason}`.
  The lines around it are the scene: the model reads who speaks to whom and what is answered.
  """
  def explain(text, opts) do
    text = text |> to_string() |> String.trim() |> String.slice(0, 400)
    from = opts[:from] || "ja"
    to = opts[:to] || "en"
    kind = if opts[:kind] == "subtitle", do: "subtitle", else: "manga"

    lines = fn l ->
      l
      |> List.wrap()
      |> Enum.map(&String.slice(to_string(&1), 0, 200))
      |> Enum.reject(&(&1 == ""))
    end

    context = opts[:context] |> lines.() |> Enum.take(-8)
    after_lines = opts[:after] |> lines.() |> Enum.take(5)
    title = opts[:title] |> to_string() |> String.trim() |> String.slice(0, 120)
    scene = %{before: context, after: after_lines, title: title}

    word = opts[:word] |> to_string() |> String.trim() |> String.slice(0, 40)
    word = if word != "" and String.contains?(text, word), do: word, else: nil

    key =
      :crypto.hash(
        :sha256,
        :erlang.term_to_binary({@version, model(), from, to, kind, text, scene, word})
      )
      |> Base.encode16(case: :lower)

    cond do
      text == "" ->
        {:error, :empty}

      true ->
        case Roki.Kept.get("ai_explain", key) do
          {:ok, data, _} ->
            {:ok, data, :kept}

          _ ->
            with :ok <- budget(opts[:user]),
                 {:ok, api_key} <- api_key(),
                 {:ok, data, _usage} <- ask(model(), api_key, text, from, to, kind, scene, word) do
              Roki.Kept.put("ai_explain", key, data, true)
              {:ok, data, :asked}
            end
        end
    end
  end

  defp budget(user) do
    with :ok <- Roki.RateLimit.check(:ai_explain, {:user, user}, 60, :timer.minutes(10)),
         :ok <- Roki.RateLimit.check(:ai_explain_site, :site, 600, :timer.hours(1)) do
      :ok
    else
      {:error, {:rate_limited, secs}} -> {:error, {:rate_limited, secs}}
    end
  end

  defp api_key do
    case PhoenixKit.Integrations.get_credentials("openrouter") do
      {:ok, %{"api_key" => k}} when is_binary(k) and k != "" -> {:ok, k}
      _ -> {:error, :no_key}
    end
  end

  @doc """
  The same request to another model, neither kept nor counted against the budget — for comparing
  models (run on the live node). → `{:ok, map, usage, ms}`.
  """
  def try_model(model, text, opts) do
    with {:ok, api_key} <- api_key() do
      lines = fn l -> l |> List.wrap() |> Enum.map(&to_string/1) end

      scene = %{
        before: lines.(opts[:context]),
        after: lines.(opts[:after]),
        title: to_string(opts[:title] || "")
      }

      t0 = System.monotonic_time(:millisecond)

      case ask(
             model,
             api_key,
             text,
             opts[:from] || "ja",
             opts[:to] || "en",
             opts[:kind] || "manga",
             scene,
             opts[:word]
           ) do
        {:ok, data, usage} -> {:ok, data, usage, System.monotonic_time(:millisecond) - t0}
        other -> other
      end
    end
  end

  defp ask(model, api_key, text, from, to, kind, scene, word) do
    src = Map.get(@langs, from, from)
    tgt = Map.get(@langs, to, to)

    where =
      if kind == "subtitle",
        do: "a subtitle line from a film or series",
        else: "a speech bubble from a manga"

    system =
      """
      You explain #{src} dialogue to a learner whose language is #{tgt}. The line is #{where}.
      Answer only in the given JSON shape. Write every gloss, meaning and note in #{tgt}.
      - translation: a natural #{tgt} rendering of the line, as a native speaker would say it.
      - literal: a word-for-word #{tgt} rendering that keeps the original's order and structure.
      - phrases: the line cut into meaningful chunks (a word with its particles and endings, a set
        phrase kept whole), covering the whole line in order, punctuation left out. "text" is
        exactly as in the line. "reading" is the hiragana reading for Japanese (empty if the chunk
        is already all kana), empty for other languages. "gloss" is at most six words.
      - idioms: set phrases, idioms, proverbs, slang expressions in the line; empty if none.
      - grammar: the grammar patterns worth knowing in the line (a pattern as it is written in
        dictionaries, e.g. 〜ないと, 〜たら), each with what it does in a short sentence; at most four.
      - tone: register and voice in a few words (polite, casual, rough, childish, archaic, dialect…).
      - note: what the line leaves unsaid that a learner needs (a dropped subject, who is meant, a
        pun, a cultural point), in one or two sentences; empty if nothing.
      - scene: one sentence on what is happening around the line — who is speaking to whom, what
        it answers or leads to — read from the lines around it; empty if there are none.
      The lines before and after are the scene the line sits in: use them to work out who speaks
      to whom, what is being answered or referred to, and why the tone is what it is, and explain
      the line as it is meant in that scene (a word's sense, the dropped subject, the slang between
      friends). Explain only the marked line, not the others. Name a character only when the
      lines themselves name them — never guess who speaks from the title or what you know of the
      story; say "the speaker", "the girl", "his friend" instead.
      """ <> word_focus(word, tgt)

    user =
      if(scene.title == "", do: "", else: "From: #{scene.title}\n\n") <>
        if(scene.before == [],
          do: "",
          else: "Before:\n" <> Enum.map_join(scene.before, "\n", &("- " <> &1)) <> "\n\n"
        ) <>
        "LINE TO EXPLAIN:\n" <>
        text <>
        if(scene.after == [],
          do: "",
          else: "\n\nAfter:\n" <> Enum.map_join(scene.after, "\n", &("- " <> &1))
        )

    body = %{
      model: model,
      temperature: 0,
      max_tokens: 2500,
      # no thinking before answering: it was half the bill (300–450 tokens a line, billed as
      # output) and, counted against max_tokens, cut long answers off mid-JSON
      reasoning: %{enabled: Application.get_env(:roki, :ai_reasoning, false)},
      messages: [%{role: "system", content: system}, %{role: "user", content: user}],
      response_format: %{
        type: "json_schema",
        json_schema: %{name: "line_explanation", strict: true, schema: schema()}
      }
    }

    case Req.post(@endpoint,
           json: body,
           headers: [
             {"authorization", "Bearer " <> api_key},
             {"http-referer", "https://roki.ee"},
             {"x-title", "Roki"}
           ],
           retry: false,
           receive_timeout: 60_000
         ) do
      {:ok,
       %{status: 200, body: %{"choices" => [%{"message" => %{"content" => content}} | _]} = resp}} ->
        case decode(content) do
          {:ok, data} ->
            Logger.info(
              "ai explain: #{model} #{String.length(text)} chars, usage #{inspect(resp["usage"])}"
            )

            {:ok, data, resp["usage"]}

          :error ->
            Logger.warning(
              "ai explain: #{model} gave no readable answer (finish #{inspect(get_in(resp, ["choices", Access.at(0), "finish_reason"]))}, usage #{inspect(resp["usage"])}): #{String.slice(to_string(content), 0, 200)}"
            )

            {:error, :bad_answer}
        end

      {:ok, %{status: status, body: body}} ->
        Logger.warning(
          "ai explain: OpenRouter #{status}: #{inspect(body) |> String.slice(0, 300)}"
        )

        {:error, {:upstream, status}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # One word of the line, rather than the whole line: the same JSON shape, turned on the word.
  defp word_focus(nil, _), do: ""

  defp word_focus(word, tgt) do
    """

    FOCUS ON ONE WORD: explain only "#{word}" as it is used in this line, not the whole line.
    - translation: what "#{word}" means here, in #{tgt}, in a few words.
    - literal: its dictionary form and part of speech, and the exact conjugation or inflection it has here.
    - phrases: "#{word}" broken into its parts (stem, endings, particles attached), in order.
    - idioms: a set phrase or idiom it belongs to here, if any.
    - grammar: the grammar its form uses here (conjugation, particle, construction).
    - tone: its register.
    - note: its other common meanings, in one short sentence.
    """
  end

  # the content is the JSON (some providers wrap it in a fence)
  defp decode(content) when is_binary(content) do
    json = content |> String.trim() |> String.replace(~r/^```(?:json)?\s*|\s*```$/, "")

    case Jason.decode(json) do
      {:ok, %{"translation" => _} = d} -> {:ok, d}
      _ -> :error
    end
  end

  defp decode(_), do: :error

  defp schema do
    str = %{type: "string"}

    obj = fn props ->
      %{type: "object", properties: props, required: Map.keys(props), additionalProperties: false}
    end

    obj.(%{
      translation: str,
      literal: str,
      phrases: %{type: "array", items: obj.(%{text: str, reading: str, gloss: str})},
      idioms: %{type: "array", items: obj.(%{phrase: str, meaning: str})},
      grammar: %{type: "array", items: obj.(%{pattern: str, meaning: str})},
      tone: str,
      note: str,
      scene: str
    })
  end
end
