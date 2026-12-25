"""Compare classic models on handwritten digits. Swap in your own X and y."""

from sklearn.datasets import load_digits
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report
from sklearn.model_selection import cross_val_score, train_test_split
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVC

X, y = load_digits(return_X_y=True)
X_train, X_test, y_train, y_test = train_test_split(
    X, y, test_size=0.2, stratify=y, random_state=0
)

models = {
    "logistic regression": make_pipeline(
        StandardScaler(), LogisticRegression(max_iter=1000)
    ),
    "random forest": RandomForestClassifier(n_estimators=300, random_state=0),
    "support vectors": make_pipeline(StandardScaler(), SVC()),
}

scores = {}
for name, model in models.items():
    scores[name] = cross_val_score(model, X_train, y_train, cv=5).mean()
    print(f"{name:20} cross-validation accuracy {scores[name]:.4f}")

best = max(scores, key=lambda name: scores[name])
model = models[best].fit(X_train, y_train)
print(f"\nBest: {best}")
print(classification_report(y_test, model.predict(X_test)))
