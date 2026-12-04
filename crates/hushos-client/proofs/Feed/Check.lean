import Feed.Right
-- Nothing here may rest on more than Lean's own three axioms: no `sorry`, and no `native_decide`.
/-- info: 'Feed.a_finished_sync_has_what_the_server_has' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Feed.a_finished_sync_has_what_the_server_has
/-- info: 'Feed.the_mirror_is_right_up_to_its_cursor' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Feed.the_mirror_is_right_up_to_its_cursor
/-- info: 'Feed.every_tree_is_right_as_far_as_it_stands' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Feed.every_tree_is_right_as_far_as_it_stands
/-- info: 'Feed.the_mirror_never_goes_back' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Feed.the_mirror_never_goes_back
/-- info: 'Feed.and_all_of_it_when_nothing_changed' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Feed.and_all_of_it_when_nothing_changed
