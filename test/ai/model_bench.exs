# Compare OpenRouter models on the same lines with the production prompt (Roki.AI.Explain.try_model,
# run on the live node — nothing kept, nothing counted against the budget). Results go to
# /root/panel-eval/ai-bench/results.json. Run: elixir --sname b$$ --hidden --cookie "$(cat /root/.erlang.cookie)" test/ai/model_bench.exs
node = :"app@#{elem(:inet.gethostname(), 1)}"
true = Node.connect(node)

cases = [
  %{
    id: "1 slang",
    text: "イミわかんないマジむかつく",
    from: "ja",
    kind: "manga",
    title: "Spy x Family",
    context: ["でさー"],
    after: ["パパが「ヅラ写真を奪われたー」とか言って八つ当たりしてくんの", "ねぇねぇロバートぉ", "ねえ聞いてるロバート？", "ん？ああ災難だね"]
  },
  %{
    id: "2 zura",
    text: "パパが「ヅラ写真を奪われたー」とか言って八つ当たりしてくんの",
    from: "ja",
    kind: "manga",
    title: "Spy x Family",
    context: ["でさー", "イミわかんないマジむかつく"],
    after: ["ねぇねぇロバートぉ", "ねえ聞いてるロバート？", "ん？ああ災難だね", "私たちってさいつか結ばれたりするのかしら？"]
  },
  %{
    id: "3 minister",
    text: "外務大臣がヅラだという証拠写真",
    from: "ja",
    kind: "manga",
    title: "Spy x Family",
    context: ["約束のものだ"],
    after: ["ネガもある", "よくやった", "こいつがあれば奴を辞任に追いこめる", "次も頼んだぞ"]
  },
  %{
    id: "4 kanke",
    text: "．．．．．．ま王太子様にはカンケーない話か",
    from: "ja",
    kind: "manga",
    title: "Kenja no Mago",
    context: ["聞いたかよ", "再三送り込んだ部隊もほぼ壊滅したって", "高等魔法学院生にも討伐要請来てるらしいぜ"],
    after: ["討伐隊に志願した！？ディセウムお前自分の立場を分かって．．．", "友人達が死地に赴こうとしているのに学院トップの私には安全な場所にいろと？"]
  },
  %{
    id: "5 yagaru",
    text: "魔法で身体強化してやがるな．．．！！",
    from: "ja",
    kind: "manga",
    title: "Kenja no Mago",
    context: ["この敏捷性．．．", "だったら先に．．．"],
    after: []
  },
  %{
    id: "6 rashii",
    text: "高等魔法学院生にも討伐要請来てるらしいぜ",
    from: "ja",
    kind: "manga",
    title: "Kenja no Mago",
    context: ["聞いたかよ", "再三送り込んだ部隊もほぼ壊滅したって"],
    after: ["．．．．．．ま王太子様にはカンケーない話か", "討伐隊に志願した！？ディセウムお前自分の立場を分かって．．．"]
  },
  %{
    id: "7 toujours",
    text: "Tu travailles toujours à la bibliothèque ?",
    from: "fr",
    kind: "subtitle",
    title: "Study player",
    context: [
      "Il fait beau aujourd'hui, n'est-ce pas ?",
      "Oui, c'est parfait pour se promener après le déjeuner."
    ],
    after: ["Oui, depuis trois ans maintenant."]
  }
]

models =
  ~w(anthropic/claude-haiku-5.5 deepseek/deepseek-v4.1-flash-1017 deepseek/deepseek-v4-flash qwen/qwen3.8-flash qwen/qwen3.5-flash-02-23 google/gemini-2.5-flash-lite openai/gpt-5-nano z-ai/glm-5.3-flash tencent/hy4-flash inclusionai/ling-3.0-flash thinkingmachines/inkling-2-mini minimax/minimax-m3.1-flash xiaomi/mimo-v2.6-flash)

jobs = for m <- models, c <- cases, do: {m, c}

results =
  jobs
  |> Task.async_stream(
    fn {m, c} ->
      opts = [from: c.from, kind: c.kind, title: c.title, context: c.context, after: c.after]

      r =
        try do
          :erpc.call(node, Roki.AI.Explain, :try_model, [m, c.text, opts], 120_000)
        catch
          k, e -> {:error, {k, e}}
        end

      case r do
        {:ok, d, u, ms} ->
          %{
            model: m,
            case: c.id,
            ok: true,
            ms: ms,
            cost: u["cost"],
            in: u["prompt_tokens"],
            out: u["completion_tokens"],
            reasoning: get_in(u, ["completion_tokens_details", "reasoning_tokens"]),
            answer: d
          }

        other ->
          %{model: m, case: c.id, ok: false, error: inspect(other) |> String.slice(0, 200)}
      end
    end, max_concurrency: 6, timeout: 150_000, on_timeout: :kill_task)
  |> Enum.map(fn
    {:ok, r} -> r
    {:exit, e} -> %{ok: false, error: inspect(e)}
  end)

:erpc.call(node, File, :write!, [
  "/root/panel-eval/ai-bench/results.json",
  :erpc.call(node, Jason, :encode!, [results, [pretty: true]])
])

for m <- models do
  rs = Enum.filter(results, &(&1[:model] == m))
  ok = Enum.filter(rs, & &1.ok)
  avg = fn k -> if ok == [], do: 0, else: Enum.sum(Enum.map(ok, &(&1[k] || 0))) / length(ok) end

  IO.puts(
    String.pad_trailing(m, 40) <>
      " ok #{length(ok)}/#{length(rs)} · avg $#{:erlang.float_to_binary(avg.(:cost) * 1.0, decimals: 6)} · #{round(avg.(:ms))} ms · out #{round(avg.(:out))}"
  )
end
