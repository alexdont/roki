defmodule Roki.ProfileNumbersTest do
  use Roki.DataCase, async: true
  alias Roki.ProfileNumbers

  @uuid "01a16aef-0000-7000-8000-00000000188a"

  test "pieces are kept apart and come back as they were (float keys too)" do
    assert ProfileNumbers.get(@uuid) == %{}
    ProfileNumbers.put(@uuid, :ratings, %{"movie" => %{7.5 => 3, 8.0 => 1}})
    ProfileNumbers.put(@uuid, :counts, %{watched: 10, films: 4, kinds: %{films: 4}})
    ProfileNumbers.put(@uuid, :counts, %{watched: 11, films: 5, kinds: %{films: 5}})

    assert %{
             ratings: %{"movie" => %{7.5 => 3, 8.0 => 1}},
             counts: %{watched: 11, films: 5}
           } = ProfileNumbers.get(@uuid)

    refute Map.has_key?(ProfileNumbers.get(@uuid), :hours)
  end
end
