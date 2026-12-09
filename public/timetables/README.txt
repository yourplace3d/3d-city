Timetables for the Public transport layer of Your Place · Data

berlin-2027-01.zip
  Central Berlin's public transport timetable (GTFS), used by "Try Berlin's timetable":
  S-Bahn, U-Bahn, trams, buses and regional trains in a square of 7 × 7 km around
  Alexanderplatz, for 12 Jan to 6 Mar 2027.
  Source: VBB Verkehrsverbund Berlin-Brandenburg GmbH, open data, www.vbb.de
  (the copy the Mobility Database keeps, mobilitydatabase.org, feed mdb-3233:
  https://storage.googleapis.com/mobilitydata-datasets-prod/mdb-3233/latest.zip)
  Licence: Creative Commons Attribution 4.0 (CC BY 4.0),
  https://creativecommons.org/licenses/by/4.0/
  Changes: cut down from the timetable of all of Berlin and Brandenburg (83 MB) to the trips
  that run through the square, each from the stop before it to the stop after it, with that
  stretch of its line, and to the days named above; only the files and columns the app reads
  are kept, and the ids are renumbered. Times, stops and lines are VBB's, unchanged, but for
  one thing: the trips of the evening of 11 Jan that run on past midnight are kept as trips of
  12 Jan, from their first stop after midnight (25:10 on the 11th is written 1:10 on the 12th),
  so that the first day has its night. (A vehicle under way at midnight is therefore missing
  on that one day until its next stop, a few minutes at most.)

  Why those days: VBB's file of December 2026 runs to 11 Dec 2027, but not for every operator
  and not for every line. The regional trains of the 2027 timetable start on 13 Dec 2026. The
  U3 has no trips from 13 Dec 2026 to 10 Jan 2027, and the U1's are missing from 13 Dec 2026
  into May 2027 (the file does not say whether they do not run or are only not in it yet). The
  S15 has none on 7 and 8 Mar and none from 13 Mar 2027, a third of the S-Bahn's trips are
  missing from 25 Mar 2027 and all of them from 13 Jun 2027. The example keeps days on which
  every operator's and every line's trips are whole: from the day after the U3 comes back (so
  that the first night has a whole evening before it) to the day before the S15's first gap.
  It ends before Mon 8 Mar for a second reason: that day is a public holiday in Berlin, and on
  a day outside those kept the app shows the nearest one with the same weekday (and says
  which), so the first and the last week stand for every day before and after. The example
  has the U3 on the line through Kreuzberg, and no U1.

  Remake it when VBB's file has the next months (by early March 2027):
  1. Find the days. This prints each operator's trips week by week, the lines that have days
     with few or no trips, and the days on which every operator's and line's are whole:
       node tools/timetable/cut.mjs GTFS.zip out.zip --lat 52.5219 --lon 13.4132 --half 3500
     It also names the lines it does not look at, because they have trips in fewer than half
     of those weeks (the U1 was one, and buses that stand in for a train): those are yours to
     judge.
  2. Cut it for those days, under a NEW file name: berlin-, the year and the month of the first
     day (berlin-2027-03.zip). A browser that has the old file keeps it under the old name, so
     a remade file with the same name would never reach the people who tried the example before.
       node tools/timetable/cut.mjs GTFS.zip public/timetables/berlin-2027-03.zip \
         --lat 52.5219 --lon 13.4132 --half 3500 --from <first day> --until <last day>
     Read what it prints again. With the two dates it also says when the first day has trips
     twice (then start a day later), and when the first or the last week has a thin day, a
     public holiday for one (then start after it or end before it, and cut once more).
  3. Delete the old file, put the new name in src/data/sources/transitDemo.ts, and the name and
     the days in this note. `npm test` reads the new file and checks its name and its days.
