defmodule RokiWeb.AiController do
  @moduledoc """
  `POST /ai/explain` `{text, lang, to?, kind: "manga" | "subtitle", context: [earlier lines]}` →
  `Roki.AI.Explain`'s fixed-shape explanation of the line, as JSON (`kept: true` when it was
  already known). Signed-in accounts; a new line is asked within a per-account budget.
  """
  use RokiWeb, :controller

  def explain(conn, params) do
    case conn.assigns[:phoenix_kit_current_user] do
      nil ->
        send_resp(conn, 401, "sign in")

      user ->
        opts = [
          from: params["lang"] || "ja",
          to: params["to"] || "en",
          kind: params["kind"],
          context: List.wrap(params["context"]) |> Enum.filter(&is_binary/1),
          word: params["word"],
          after: List.wrap(params["after"]) |> Enum.filter(&is_binary/1),
          title: params["title"],
          user: user.uuid
        ]

        case Roki.AI.Explain.explain(params["text"] || "", opts) do
          {:ok, data, how} ->
            json(conn, %{explanation: data, kept: how == :kept})

          {:error, {:rate_limited, secs}} ->
            conn
            |> put_resp_header("retry-after", to_string(secs))
            |> put_status(429)
            |> json(%{error: "too many new lines just now — try again in #{secs} s"})

          {:error, :no_key} ->
            conn |> put_status(503) |> json(%{error: "no OpenRouter key is set up"})

          {:error, :empty} ->
            conn |> put_status(400) |> json(%{error: "no text"})

          {:error, reason} ->
            conn
            |> put_status(502)
            |> json(%{error: "the explanation could not be had (#{inspect(reason)})"})
        end
    end
  end
end
