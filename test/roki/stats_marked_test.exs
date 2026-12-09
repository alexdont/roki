defmodule Roki.StatsMarkedTest do
  use ExUnit.Case, async: true

  # Overgeared (2026-11-30): ten episodes marked were dated by the anime list entry (June), so
  # only "all time" held them. The marks' own times date a title now.
  @tag :tmp_dir
  test "a title is dated by its latest watched mark; imports, syncs and cleared places date nothing",
       %{tmp_dir: dir} do
    seen = fn at -> %{"data" => "seen", "deleted" => false, "updated_at" => at} end
    import_at = 1_790_000_000

    positions =
      %{
        "mal-64340-e1" => seen.(1_796_002_688),
        "mal-64340-e10" => seen.(1_796_036_770),
        # A place cleared, not a mark of watching.
        "mal-11061-e134" => %{"data" => "", "deleted" => false, "updated_at" => 1_796_000_000},
        "movie-129" => seen.(1_795_000_000),
        "tv-1396-s1e2" => %{"data" => "seen", "deleted" => true, "updated_at" => 1_796_100_000}
      }
      # An import: one second, many titles.
      |> Map.merge(Map.new(1..5, &{"movie-#{900 + &1}", seen.(import_at)}))

    path = Path.join(dir, "sync.json")
    File.write!(path, Jason.encode!(%{"positions" => positions}))

    m = Roki.Stats.marked_at(path)
    assert m[{"mal", 64_340}] == 1_796_036_770
    assert m[{"movie", 129}] == 1_795_000_000
    refute Map.has_key?(m, {"mal", 11_061})
    refute Map.has_key?(m, {"tv", 1396})
    refute Map.has_key?(m, {"movie", 901})
  end

  test "a title played to the end (\"done\") is dated like one ticked" do
    path =
      Path.join(System.tmp_dir!(), "roki-marked-done-#{System.unique_integer([:positive])}.json")

    File.write!(
      path,
      Jason.encode!(%{
        "positions" => %{
          "mal-64340-e11" => %{
            "data" => "done",
            "deleted" => false,
            "updated_at" => 1_796_172_429
          },
          "movie-77" => %{"data" => "1234", "deleted" => false, "updated_at" => 1_796_172_500}
        }
      })
    )

    dates = Roki.Stats.marked_at(path)
    File.rm(path)
    assert Enum.any?(dates, fn {_k, at} -> at == 1_796_172_429 end)
    refute Enum.any?(dates, fn {_k, at} -> at == 1_796_172_500 end)
  end

  test "no sync file, no dates", do: assert(Roki.Stats.marked_at("/nonexistent/sync.json") == %{})
end
