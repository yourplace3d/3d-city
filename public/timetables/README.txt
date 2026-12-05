Timetables for the Public transport layer of Your Place · Data

berlin-2026-12.zip
  Central Berlin's public transport timetable (GTFS), used by "Try Berlin's timetable":
  S-Bahn, U-Bahn, trams, buses and regional trains in a square of 7 × 7 km around
  Alexanderplatz, for 14 Dec 2026 to 24 Mar 2027.
  Source: VBB Verkehrsverbund Berlin-Brandenburg GmbH, open data, www.vbb.de
  (the copy the Mobility Database keeps, mobilitydatabase.org, feed mdb-3233)
  Licence: Creative Commons Attribution 4.0 (CC BY 4.0),
  https://creativecommons.org/licenses/by/4.0/
  Changes: cut down from the timetable of all of Berlin and Brandenburg (83 MB) to the trips
  that run through the square, each from the stop before it to the stop after it, with that
  stretch of its line, and to the days named above; only the files and columns the app reads
  are kept, and the ids are renumbered. Times, stops and lines are VBB's, unchanged, but for
  one thing: the trips of the evening of 13 Dec that run on past midnight are kept as trips of
  14 Dec, from their first stop after midnight (25:10 on the 13th is written 1:10 on the 14th),
  so that the first day has its night. (A vehicle under way at midnight is therefore missing
  on that one day until its next stop, a few minutes at most.)

  Why those days: VBB's file of December 2026 runs to 11 Dec 2027, but not for every operator.
  The regional trains of the 2027 timetable start on 13 Dec 2026, a third of the S-Bahn's trips
  are missing from 25 Mar 2027 and all of them from 13 Jun 2027. The example keeps the days on
  which every operator's trips are whole, less the first: on the morning of 13 Dec, when the
  timetable year changes, the file has some night buses and trams twice (as the last trips of
  the old year's last day and as the first of the new year's). On a day outside those kept the
  app shows the nearest one with the same weekday, and says which.

  Remake it when VBB's file has the S-Bahn's next months (by late March 2027):
  1. Find the days. This prints each operator's trips week by week, and the days on which
     all of them are whole:
       node tools/timetable/cut.mjs GTFS.zip out.zip --lat 52.5219 --lon 13.4132 --half 3500
     (With --from, it also says when the first day has trips twice: then start a day later.)
  2. Cut it for those days, under a NEW file name: berlin-, the year and the month of the first
     day (berlin-2027-03.zip). A browser that has the old file keeps it under the old name, so
     a remade file with the same name would never reach the people who tried the example before.
       node tools/timetable/cut.mjs GTFS.zip public/timetables/berlin-2027-03.zip \
         --lat 52.5219 --lon 13.4132 --half 3500 --from <first day> --until <last day>
  3. Delete the old file, put the new name in src/data/sources/transitDemo.ts, and the name and
     the days in this note. `npm test` reads the new file and checks its name and its days.
