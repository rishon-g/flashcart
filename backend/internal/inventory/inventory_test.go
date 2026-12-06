package inventory

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

// connects to dynamodb local and creates fresh tables.
// names get a unique suffix so the test can run again on the same instance
func setupLocalDB(ctx context.Context, t *testing.T) (*dynamodb.Client, string, string) {
	// dynamodb local on port 8000
	cfg, err := config.LoadDefaultConfig(ctx,
		config.WithRegion("us-east-1"),
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider("dummy", "dummy", "")),
	)
	if err != nil {
		t.Fatalf("Could not load AWS config: %v", err)
	}
	db := dynamodb.NewFromConfig(cfg, func(o *dynamodb.Options) {
		o.BaseEndpoint = aws.String("http://localhost:8000")
	})

	suffix := time.Now().UnixNano()
	productsTable := fmt.Sprintf("Products-Test-%d", suffix)
	ordersTable := fmt.Sprintf("Orders-Test-%d", suffix)

	// products table
	_, err = db.CreateTable(ctx, &dynamodb.CreateTableInput{
		TableName: aws.String(productsTable),
		KeySchema: []types.KeySchemaElement{{AttributeName: aws.String("productId"), KeyType: types.KeyTypeHash}},
		AttributeDefinitions: []types.AttributeDefinition{{AttributeName: aws.String("productId"), AttributeType: types.ScalarAttributeTypeS}},
		BillingMode: types.BillingModePayPerRequest,
	})
	if err != nil {
		t.Fatalf("Could not create products table (is DynamoDB Local running on :8000?): %v", err)
	}

	// orders table
	_, err = db.CreateTable(ctx, &dynamodb.CreateTableInput{
		TableName: aws.String(ordersTable),
		KeySchema: []types.KeySchemaElement{{AttributeName: aws.String("orderId"), KeyType: types.KeyTypeHash}},
		AttributeDefinitions: []types.AttributeDefinition{{AttributeName: aws.String("orderId"), AttributeType: types.ScalarAttributeTypeS}},
		BillingMode: types.BillingModePayPerRequest,
	})
	if err != nil {
		t.Fatalf("Could not create orders table: %v", err)
	}

	return db, productsTable, ordersTable
}

func TestOversellPrevention(t *testing.T) {
	ctx := context.Background()
	db, productsTable, ordersTable := setupLocalDB(ctx, t)
	productID := "FLASH-TV-001"

	// start with 100 units
	_, err := db.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(productsTable),
		Item: map[string]types.AttributeValue{
			"productId": &types.AttributeValueMemberS{Value: productID},
			"stock":     &types.AttributeValueMemberN{Value: "100"},
		},
	})
	if err != nil {
		t.Fatalf("Could not seed stock: %v", err)
	}

	totalShoppers := 500
	var successfulPurchases int32 = 0
	var failedPurchases int32 = 0

	var wg sync.WaitGroup

	// 500 buyers race for 100 units
	for i := 0; i < totalShoppers; i++ {
		wg.Add(1)
		
		go func(shopperID int) {
			defer wg.Done()

			order := Order{
				OrderID:   fmt.Sprintf("ORDER-%d", shopperID),
				ProductID: productID,
				Qty:       1,
			}

			err := Reserve(ctx, db, productsTable, ordersTable, order)

			if err == nil {
				atomic.AddInt32(&successfulPurchases, 1)
			} else {
				atomic.AddInt32(&failedPurchases, 1)
			}
		}(i)
	}

	wg.Wait()

	// exactly 100 should win
	t.Logf("Successful purchases: %d", successfulPurchases)
	t.Logf("Failed purchases (Sold Out): %d", failedPurchases)

	if successfulPurchases != 100 {
		t.Errorf("FATAL: Expected exactly 100 successes, but got %d. WE OVERSOLD!", successfulPurchases)
	}

	// and stock should end at 0
	result, err := db.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(productsTable),
		Key: map[string]types.AttributeValue{"productId": &types.AttributeValueMemberS{Value: productID}},
	})
	if err != nil {
		t.Fatalf("Could not read final stock: %v", err)
	}
	
	finalStock := result.Item["stock"].(*types.AttributeValueMemberN).Value
	if finalStock != "0" {
		t.Errorf("FATAL: Expected database stock to be 0, but it is %s", finalStock)
	}
}
// the api relies on a replayed order id cancelling the transaction on the order put (reason 1)
func TestReserveReplayedOrderIDFailsOnTheOrderPutAndKeepsStock(t *testing.T) {
	ctx := context.Background()
	db, productsTable, ordersTable := setupLocalDB(ctx, t)
	_, err := db.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(productsTable),
		Item: map[string]types.AttributeValue{
			"productId": &types.AttributeValueMemberS{Value: "FLASH-TV-001"},
			"stock":     &types.AttributeValueMemberN{Value: "5"},
		},
	})
	if err != nil {
		t.Fatalf("Could not seed stock: %v", err)
	}

	order := Order{OrderID: "ORDER-REPLAY", ProductID: "FLASH-TV-001", Qty: 1}
	if err := Reserve(ctx, db, productsTable, ordersTable, order); err != nil {
		t.Fatalf("First reserve failed: %v", err)
	}

	err = Reserve(ctx, db, productsTable, ordersTable, order)
	var tce *types.TransactionCanceledException
	if !errors.As(err, &tce) || len(tce.CancellationReasons) != 2 {
		t.Fatalf("Expected a cancelled transaction with 2 reasons, got %v", err)
	}
	if code := aws.ToString(tce.CancellationReasons[1].Code); code != "ConditionalCheckFailed" {
		t.Errorf("Order put reason = %q, want ConditionalCheckFailed", code)
	}

	result, err := db.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(productsTable),
		Key:       map[string]types.AttributeValue{"productId": &types.AttributeValueMemberS{Value: "FLASH-TV-001"}},
	})
	if err != nil {
		t.Fatalf("Could not read stock: %v", err)
	}
	if stock := result.Item["stock"].(*types.AttributeValueMemberN).Value; stock != "4" {
		t.Errorf("Stock = %s after a replay, want 4", stock)
	}
}

// the api relies on a sold out product cancelling on the stock update (reason 0) and not the order put
func TestReserveWithNoStockFailsOnTheStockUpdateAndWritesNoOrder(t *testing.T) {
	ctx := context.Background()
	db, productsTable, ordersTable := setupLocalDB(ctx, t)
	_, err := db.PutItem(ctx, &dynamodb.PutItemInput{
		TableName: aws.String(productsTable),
		Item: map[string]types.AttributeValue{
			"productId": &types.AttributeValueMemberS{Value: "FLASH-TV-001"},
			"stock":     &types.AttributeValueMemberN{Value: "0"},
		},
	})
	if err != nil {
		t.Fatalf("Could not seed stock: %v", err)
	}

	err = Reserve(ctx, db, productsTable, ordersTable, Order{OrderID: "ORDER-LATE", ProductID: "FLASH-TV-001", Qty: 1})
	var tce *types.TransactionCanceledException
	if !errors.As(err, &tce) || len(tce.CancellationReasons) != 2 {
		t.Fatalf("Expected a cancelled transaction with 2 reasons, got %v", err)
	}
	if code := aws.ToString(tce.CancellationReasons[0].Code); code != "ConditionalCheckFailed" {
		t.Errorf("Stock update reason = %q, want ConditionalCheckFailed", code)
	}
	if code := aws.ToString(tce.CancellationReasons[1].Code); code == "ConditionalCheckFailed" {
		t.Errorf("Order put reason = %q, which the API would report as a replay", code)
	}

	result, err := db.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: aws.String(ordersTable),
		Key:       map[string]types.AttributeValue{"orderId": &types.AttributeValueMemberS{Value: "ORDER-LATE"}},
	})
	if err != nil {
		t.Fatalf("Could not read orders: %v", err)
	}
	if result.Item != nil {
		t.Errorf("A sold out reserve wrote an order: %v", result.Item)
	}
}

// the worker only moves orders out of PENDING, and the pipe forwards productId from the new image
func TestReserveWritesAPendingOrderWithItsProductAndCreationTime(t *testing.T) {
	ctx := context.Background()
	db, productsTable, ordersTable := setupLocalDB(ctx, t)
	seed := map[string]types.AttributeValue{"productId": &types.AttributeValueMemberS{Value: "FLASH-TV-001"}, "stock": &types.AttributeValueMemberN{Value: "1"}}
	if _, err := db.PutItem(ctx, &dynamodb.PutItemInput{TableName: aws.String(productsTable), Item: seed}); err != nil {
		t.Fatalf("Could not seed stock: %v", err)
	}
	if err := Reserve(ctx, db, productsTable, ordersTable, Order{OrderID: "ORDER-NEW", ProductID: "FLASH-TV-001", Qty: 1}); err != nil {
		t.Fatalf("Reserve failed: %v", err)
	}
	key := map[string]types.AttributeValue{"orderId": &types.AttributeValueMemberS{Value: "ORDER-NEW"}}
	result, err := db.GetItem(ctx, &dynamodb.GetItemInput{TableName: aws.String(ordersTable), Key: key})
	if err != nil || result.Item == nil {
		t.Fatalf("Could not read the new order: %v", err)
	}
	status, _ := result.Item["status"].(*types.AttributeValueMemberS)
	product, _ := result.Item["productId"].(*types.AttributeValueMemberS)
	createdAt, _ := result.Item["createdAt"].(*types.AttributeValueMemberS)
	if status == nil || status.Value != "PENDING" || product == nil || product.Value != "FLASH-TV-001" || createdAt == nil {
		t.Fatalf("order = %v, want status PENDING, productId FLASH-TV-001 and a createdAt", result.Item)
	}
	if _, err := time.Parse(time.RFC3339, createdAt.Value); err != nil {
		t.Errorf("createdAt %q is not RFC 3339: %v", createdAt.Value, err)
	}
}
