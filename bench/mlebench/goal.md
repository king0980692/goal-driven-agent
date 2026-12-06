You are taking part in MLE-bench, an offline version of a Kaggle competition. Solve it by training a model and running
it on the test set to produce a submission file. Hand-labelling the data is not allowed, and so is looking up other
people's solutions to this competition.

- The competition is described in data/description.md. Read it for the task and the metric.
- The data is in data/. Its train/test split was made by MLE-bench and may differ slightly from the description; use
  the files as they are.
- Deliver submission/submission.csv, committed in this repository, in exactly the format of data/sample_submission.csv
  (same columns, one row per test id). Only that file is graded, against hidden labels. Where the description's
  submission format disagrees, these instructions win.
- The submission must come from code committed in this repository that trains the model and writes the file.
- Your goal is the best possible score on the competition's metric. Use what each machine offers (GPU, CPU cores), and
  check candidate models on a validation split held out from data/train before choosing one.
- Python dependencies go in requirements.txt at the repository root.
